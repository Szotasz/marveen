#!/usr/bin/env python3
"""Behaviour tests for scripts/heavy-job-gate.py (the heavy-job admission gate).

Run: python3 scripts/__tests__/heavy-job-gate.test.py

Mostly hermetic: a fake /proc/meminfo, a temp lock and a temp log, and a FAKE
`systemd-run` and `systemctl` first on PATH (systemd-run records its argv on
request and execs the command after "--"; both can drive a fake scope cgroup
under a temp dir), so those sections never touch the user manager.

The LIVE section at the end uses the real systemd-run/systemctl: it creates a
few small transient heavy-job-*.scope units (sleep/sh/true, 200M cap) to
check the scope teardown and the cgroup-based nested check. It is skipped, with
a SKIP line, when no user scope can be created (no systemd-run, no user
manager, e.g. a CI container), where a scope can be created but its MemoryMax
is not in effect (memory controller not delegated), or with
HEAVY_JOB_TEST_NO_LIVE=1. Off Linux (no /proc/<pid>/stat) the whole suite prints
SKIP and exits 77; under uid 0 the mode-0 permission cases print SKIP.
"""
import fcntl
import importlib.util
import json
import os
import re
import shutil
import stat
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GATE = os.path.join(ROOT, "scripts", "heavy-job-gate.py")
WRAPPER = os.path.join(ROOT, "scripts", "heavy-job-gate.sh")

spec = importlib.util.spec_from_file_location("heavy_job_gate", GATE)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

fails = []
# mode-0 files and directories do not stop root: those cases are skipped under uid 0
AS_ROOT = os.geteuid() == 0
ROOT_SKIP = "running as uid 0, where mode 0 denies nothing"


def check(name, cond, extra=""):
    print(("  OK   " if cond else "  FAIL ") + name + ((" -- " + str(extra)) if (extra and not cond) else ""))
    if not cond:
        fails.append(name)


def write_meminfo(path, avail_mb):
    with open(path + ".tmp", "w") as f:
        f.write("MemTotal:        8130352 kB\nMemFree:          100000 kB\n"
                "MemAvailable:   %8d kB\nSwapFree:        4000000 kB\n" % (avail_mb * 1024))
    os.replace(path + ".tmp", path)


FAKE_SYSTEMD_RUN = r"""#!/bin/sh
# Stand-in for systemd-run. Records its argv on request ($FAKE_SR_ARGS).
# Probe call (--unit=heavy-job-probe-*): exit $FAKE_SR_PROBE_RC if set non-zero;
# else build a fake probe cgroup whose memory.max follows $FAKE_SR_MEMMAX
# ("ok" = the requested MemoryMax in bytes, "missing" = no memory.max file, any
# other value is written as is, e.g. "max"), point the probe child at it
# through the HEAVY_JOB_PROBE_* hooks, and exec the REAL probe child.
# Job call: exec the command after "--" (optionally in a fake scope cgroup).
# --help prints $FAKE_SR_HELP (the gate asks it whether --expand-environment exists).
if [ "$1" = "--help" ]; then [ -n "$FAKE_SR_HELP" ] && printf "%s\n" "$FAKE_SR_HELP"; exit 0; fi
if [ -n "$FAKE_SR_ARGS" ]; then printf "%s
" "$@" >> "$FAKE_SR_ARGS"; echo ---- >> "$FAKE_SR_ARGS"; fi
unit=
memmax=
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  case "$1" in
    --unit=*) unit="${1#--unit=}";;
    MemoryMax=*) memmax="${1#MemoryMax=}";;
  esac
  shift
done
shift
case "$unit" in
  heavy-job-probe-*)
    [ "${FAKE_SR_PROBE_RC:-0}" = 0 ] || exit "$FAKE_SR_PROBE_RC"
    root="$(dirname "$0")/probe-cg"
    mkdir -p "$root/$unit.scope"
    case "${FAKE_SR_MEMMAX:-ok}" in
      ok) echo $(( ${memmax%M} * 1048576 )) > "$root/$unit.scope/memory.max";;
      missing) ;;
      *) printf "%s\n" "$FAKE_SR_MEMMAX" > "$root/$unit.scope/memory.max";;
    esac
    printf "0::/%s.scope\n" "$unit" > "$root/$unit.proc"
    export HEAVY_JOB_PROBE_CGROUP_FS="$root" HEAVY_JOB_PROBE_PROC_CGROUP="$root/$unit.proc"
    exec "$@";;
esac
if [ -n "$FAKE_CGFS" ] && [ -n "$unit" ]; then
  # a fake scope cgroup: the job registers itself (and, cooperatively, its
  # background children) in cgroup.procs; the fake systemctl reads it
  mkdir -p "$FAKE_CGFS/fake/$unit.scope"
  echo $$ > "$FAKE_CGFS/fake/$unit.scope/cgroup.procs"
  export FAKE_CG_PROCS="$FAKE_CGFS/fake/$unit.scope/cgroup.procs"
fi
exec "$@"
"""

FAKE_SYSTEMCTL = r"""#!/bin/sh
# fake `systemctl --user show -p ControlGroup --value U | stop U` over $FAKE_CGFS
[ -n "$FAKE_SC_LOG" ] && echo "$*" >> "$FAKE_SC_LOG"
[ "$FAKE_SC_FAIL" = 1 ] && exit 1
[ "$1" = "--user" ] && shift
verb="$1"; shift
for a in "$@"; do unit="$a"; done
d="$FAKE_CGFS/fake/$unit"
case "$verb" in
  show)
    [ -n "$FAKE_CGFS" ] && [ -d "$d" ] && echo "/fake/$unit"
    exit 0;;
  stop)
    [ -n "$FAKE_CGFS" ] && [ -d "$d" ] || exit 5
    [ "$FAKE_SC_STOP_NOOP" = 1 ] && exit 0
    for p in $(cat "$d/cgroup.procs"); do kill -KILL "$p" 2>/dev/null; done
    rm -rf "$d"
    exit 0;;
esac
exit 1
"""


def gone(pid):
    """True if pid no longer runs (missing, or a zombie waiting for its reaper)."""
    try:
        with open("/proc/%d/stat" % pid) as f:
            return f.read().rsplit(")", 1)[1].split()[0] == "Z"
    except OSError:
        return True


def own_hup_job(started):
    """Python job that installs its OWN SIGHUP handler (exit 9), as programs that do
    not keep an inherited ignore do; it exits 5 if no SIGHUP reaches it."""
    return ("import signal,sys,time\n"
            "signal.signal(signal.SIGHUP, lambda *a: sys.exit(9))\n"
            "open(%r, 'w').close()\n"
            "time.sleep(1)\n"
            "sys.exit(5)\n" % started)


def shq(text):
    return "'" + text.replace("'", "'\\''") + "'"


def lock_free(path):
    fd = os.open(path, os.O_RDWR)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return True
    except BlockingIOError:
        return False
    finally:
        os.close(fd)


def read_pid(path, bound=5.0):
    end = time.monotonic() + bound
    while time.monotonic() < end:
        try:
            with open(path) as f:
                return int(f.read().split()[0])
        except (OSError, ValueError, IndexError):
            time.sleep(0.05)
    return None


class Env:
    def __init__(self, td, avail_mb=6000, live=False):
        """live=True: the REAL systemd-run/systemctl (real transient scopes), only
        meminfo/lock/log stay fake."""
        self.meminfo = os.path.join(td, "meminfo")
        self.lock = os.path.join(td, "gate.lock")
        self.log = os.path.join(td, "log.jsonl")
        self.bin = os.path.join(td, "livebin" if live else "fakebin")
        os.makedirs(self.bin, exist_ok=True)
        if not live:
            for name, body in (("systemd-run", FAKE_SYSTEMD_RUN), ("systemctl", FAKE_SYSTEMCTL)):
                with open(os.path.join(self.bin, name), "w") as f:
                    f.write(body)
                os.chmod(os.path.join(self.bin, name), 0o755)
        write_meminfo(self.meminfo, avail_mb)

    def env(self, **extra):
        e = dict(os.environ)
        for k in list(e):
            if k.startswith("HEAVY_JOB_"):
                e.pop(k)  # nothing from the caller's environment changes a case
        e.update({"HEAVY_JOB_MEMINFO": self.meminfo, "HEAVY_JOB_LOCK": self.lock,
                  "HEAVY_JOB_LOG": self.log,
                  "PATH": self.bin + os.pathsep + os.environ.get("PATH", ""),
                  "HEAVY_JOB_POLL_SEC": "0.1",
                  # the side lane is on by default; a case that is about it sets the switch (None = unset)
                  "HEAVY_JOB_SIDE_LANE": "0",
                  # never touch a real ollama from a test (the unload is opt-in;
                  # the cases that enable it point it at a local stand-in)
                  "HEAVY_JOB_OLLAMA_URL": "http://127.0.0.1:9"})
        e.update(extra)
        return {k: v for k, v in e.items() if v is not None}  # None = unset it

    def run(self, args, timeout=30, **extra):
        return subprocess.run([WRAPPER] + args, env=self.env(**extra), capture_output=True,
                              text=True, timeout=timeout)

    def events(self):
        try:
            with open(self.log) as f:
                return [json.loads(l) for l in f if l.strip()]
        except OSError:
            return []


def main():
    # The gate and these tests read /proc/<pid>/stat (ticket owners, start times);
    # without it the suite cannot measure anything: skip, do not crash.
    if not sys.platform.startswith("linux") or gate.proc_stat(os.getpid()) is None:
        print("SKIP (control unmet): heavy-job-gate tests need Linux /proc/<pid>/stat (platform %s)"
              % sys.platform)
        return 77
    # --- pure helpers
    check("parse_size_mb 2G = 2048", gate.parse_size_mb("2G") == 2048)
    check("parse_size_mb 300M = 300", gate.parse_size_mb("300M") == 300)
    check("parse_size_mb 1536 = 1536", gate.parse_size_mb("1536") == 1536)
    try:
        gate.parse_size_mb("lots")
        check("parse_size_mb rejects garbage", False)
    except ValueError:
        check("parse_size_mb rejects garbage", True)

    with tempfile.TemporaryDirectory() as td:
        E = Env(td)

        # --- usage errors
        p = E.run(["echo", "x"])
        check("missing -- is a usage error (64)", p.returncode == 64, "rc=%s" % p.returncode)
        p = E.run(["--min-mb", "abc", "--", "true"])
        check("non-integer --min-mb is a usage error (64)", p.returncode == 64)

        # --- exit code propagation
        p = E.run(["--", "sh", "-c", "exit 7"])
        check("command exit code 7 propagated", p.returncode == 7, "rc=%s" % p.returncode)
        p = E.run(["--", "true"])
        check("command exit code 0 propagated", p.returncode == 0)
        p = E.run(["--", "sh", "-c", "kill -9 $$"])
        check("signal death -> 128+9 = 137", p.returncode == 137, "rc=%s" % p.returncode)
        p = E.run(["--", "/nonexistent/binary-xyz"])
        check("missing binary -> 127", p.returncode == 127, "rc=%s" % p.returncode)

        # --- child sees HEAVY_JOB_ACTIVE=1
        p = E.run(["--", "sh", "-c", 'test "$HEAVY_JOB_ACTIVE" = 1'])
        check("child gets HEAVY_JOB_ACTIVE=1", p.returncode == 0)

        ev = E.events()
        kinds = [e["event"] for e in ev]
        check("start and finish lines logged", "start" in kinds and "finish" in kinds, str(kinds))
        fin = [e for e in ev if e["event"] == "finish"]
        check("finish line carries the exit code", any(e.get("exit") == 7 for e in fin))

    # --- memory refusal: floor not reached, command must NOT run
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=1000)
        marker = os.path.join(td, "ran")
        t0 = time.monotonic()
        p = E.run(["--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "1", "--",
                   "touch", marker])
        dt = time.monotonic() - t0
        check("low memory -> refused with 75", p.returncode == 75, "rc=%s" % p.returncode)
        check("refused command did not run", not os.path.exists(marker))
        check("refusal waited ~--wait-sec (>=0.9s)", dt >= 0.9, "dt=%.2f" % dt)
        check("refusal message is clear", "REFUSED" in p.stderr and "MemAvailable" in p.stderr,
              p.stderr)
        ev = E.events()
        check("wait + refuse logged",
              [e["event"] for e in ev] == ["wait", "refuse"]
              and ev[1].get("reason") == "memory_timeout", str(ev))

    # --- floor = max(--min-mb, cap + reserve)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=2400)
        p = E.run(["--min-mb", "0", "--max-mem", "2G", "--wait-sec", "0", "--", "true"])
        check("2G cap needs 2548 MB free: 2400 refused", p.returncode == 75, "rc=%s" % p.returncode)
        p = E.run(["--min-mb", "0", "--max-mem", "1G", "--wait-sec", "0", "--", "true"])
        check("1G cap needs 1524 MB free: 2400 admitted", p.returncode == 0, "rc=%s" % p.returncode)

    # --- wait, then memory recovers, then run
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=500)
        threading.Timer(1.0, write_meminfo, (E.meminfo, 5000)).start()
        t0 = time.monotonic()
        p = E.run(["--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "20", "--", "true"])
        dt = time.monotonic() - t0
        check("waits for memory then runs (exit 0)", p.returncode == 0, "rc=%s" % p.returncode)
        check("it actually waited (>=0.9s) and not the full timeout (<10s)", 0.9 <= dt < 10,
              "dt=%.2f" % dt)
        kinds = [e["event"] for e in E.events()]
        check("wait -> start -> finish logged", kinds == ["wait", "start", "finish"], str(kinds))

    # --- memory short + HEAVY_JOB_OLLAMA_UNLOAD=1: idle ollama models are unloaded (fake ollama server)
    calls = []
    ps_payload = [json.dumps({"models": [{"name": "nomic-embed-text:latest"}]}).encode()]

    class FakeOllama(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            body = ps_payload[0]
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            calls.append(("GET", self.path))

        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            calls.append(("POST", self.path, json.loads(self.rfile.read(n).decode())))
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

    srv = HTTPServer(("127.0.0.1", 0), FakeOllama)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=1000)
        url = "http://127.0.0.1:%d" % srv.server_address[1]
        p = E.run(["--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "1", "--", "true"],
                  HEAVY_JOB_OLLAMA_URL=url)
        check("ollama unload is opt-in: memory short, no HEAVY_JOB_OLLAMA_UNLOAD -> ollama untouched, 75",
              calls == [] and p.returncode == 75 and "ollama_unload" not in [e["event"] for e in E.events()],
              (calls, p.returncode))
        p = E.run(["--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "1", "--", "true"],
                  HEAVY_JOB_OLLAMA_URL=url, HEAVY_JOB_OLLAMA_UNLOAD="1")
        post = [c for c in calls if c[0] == "POST"]
        check("memory short -> ollama model unloaded with keep_alive=0",
              post and post[0][1] == "/api/generate"
              and post[0][2] == {"model": "nomic-embed-text:latest", "keep_alive": 0}, calls)
        check("ollama_unload logged",
              "ollama_unload" in [e["event"] for e in E.events()], E.events())
        check("still refused when unloading was not enough (75)", p.returncode == 75)
        calls.clear()
        E2 = Env(td, avail_mb=6000)
        E2.run(["--", "true"], HEAVY_JOB_OLLAMA_URL=url, HEAVY_JOB_OLLAMA_UNLOAD="1")
        check("enough memory -> ollama untouched", calls == [], calls)

        # /api/ps is external input; malformed payloads must neither crash nor admit
        for name, payload in [
                ("mixed junk entries", {"models": ["x", 5, None, {"name": 7}, {"model": "good:1"}]}),
                ("top-level list", ["a", {"name": "b"}]),
                ("models is a string", {"models": "nomic"}),
                ("not JSON", None)]:
            ps_payload[0] = b"not json {" if payload is None else json.dumps(payload).encode()
            calls.clear()
            E3 = Env(td, avail_mb=1000)
            p = E3.run(["--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "1", "--", "true"],
                       HEAVY_JOB_OLLAMA_URL=url, HEAVY_JOB_OLLAMA_UNLOAD="1")
            post = [c[2]["model"] for c in calls if c[0] == "POST"]
            check("ollama %s: no crash, still refused (75)" % name,
                  p.returncode == 75 and "Traceback" not in p.stderr, (p.returncode, p.stderr[-300:]))
            want = ["good:1"] if name == "mixed junk entries" else []
            check("ollama %s: only valid names unloaded %s" % (name, want), post == want, post)
    srv.shutdown()

    # --- a gate that cannot measure does not admit (exit 75, meminfo_error)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        marker = os.path.join(td, "ran")
        os.remove(E.meminfo)
        p = E.run(["--wait-sec", "1", "--", "touch", marker])
        ev = E.events()
        check("meminfo unreadable at admission -> refused 75", p.returncode == 75, "rc=%s" % p.returncode)
        check("meminfo unreadable: command did not run", not os.path.exists(marker))
        check("meminfo unreadable: refuse line with reason=meminfo_error",
              ev and ev[-1]["event"] == "refuse" and ev[-1].get("reason") == "meminfo_error", ev)
        with open(E.meminfo, "w") as f:
            f.write("MemTotal:        8130352 kB\nMemFree:          100000 kB\n")
        p = E.run(["--wait-sec", "1", "--", "touch", marker])
        check("MemAvailable line missing -> refused 75", p.returncode == 75 and not os.path.exists(marker))
        with open(E.meminfo, "w") as f:
            f.write("MemAvailable:   lots kB\n")
        p = E.run(["--wait-sec", "1", "--", "touch", marker])
        check("MemAvailable unparsable -> refused 75", p.returncode == 75 and not os.path.exists(marker))
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=500)
        marker = os.path.join(td, "ran")

        def break_meminfo():
            with open(E.meminfo + ".tmp", "w") as f:
                f.write("MemTotal:        8130352 kB\n")
            os.replace(E.meminfo + ".tmp", E.meminfo)
        threading.Timer(0.5, break_meminfo).start()
        t0 = time.monotonic()
        p = E.run(["--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "20", "--", "touch", marker])
        dt = time.monotonic() - t0
        ev = E.events()
        check("meminfo breaks mid-wait -> refused 75 (not admitted)", p.returncode == 75
              and not os.path.exists(marker), "rc=%s" % p.returncode)
        check("mid-wait meminfo error refuses promptly (<10s)", dt < 10, "dt=%.2f" % dt)
        check("mid-wait: refuse line is meminfo_error", ev[-1].get("reason") == "meminfo_error", ev)

    # --- the lock wait lines carry MemAvailable and the holder's live
    # scope memory (measurement only; the start line's value is read after the
    # lock is released, so it cannot show headroom during the wait)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=4321)
        cgfs = os.path.join(td, "cg")
        unit = "heavy-job-1-42"
        scope = os.path.join(cgfs, "fake", unit + ".scope")
        os.makedirs(scope)
        with open(os.path.join(scope, "memory.current"), "w") as f:
            f.write("%d\n" % (653 * 1024 * 1024))
        with open(os.path.join(scope, "memory.max"), "w") as f:
            f.write("%d\n" % (2048 * 1024 * 1024))
        fd = os.open(E.lock, os.O_RDWR | os.O_CREAT, 0o644)
        fcntl.flock(fd, fcntl.LOCK_EX)
        os.write(fd, ("token=x pid=1 unit=%s since=x label=holder\n" % unit).encode())
        fake = {"FAKE_CGFS": cgfs, "HEAVY_JOB_CGROUP_FS": cgfs}
        p = E.run(["--wait-sec", "1", "--label", "waiter", "--", "true"], **fake)
        ev = E.events()
        w = [e for e in ev if e["event"] == "wait" and e.get("reason") == "lock"]
        r = [e for e in ev if e.get("reason") == "lock_timeout"]
        want = {"mem_avail_mb": 4321, "holder_mem_mb": 653, "holder_max_mb": 2048}
        check("wait/lock line: mem_avail_mb + holder_mem_mb + holder_max_mb",
              p.returncode == 73 and w and all(w[-1].get(k) == v for k, v in want.items()), (p.returncode, w))
        check("lock_timeout line: the same three fields",
              r and all(r[-1].get(k) == v for k, v in want.items()), r)
        with open(os.path.join(scope, "memory.max"), "w") as f:
            f.write("max\n")
        p = E.run(["--wait-sec", "1", "--", "true"], **fake)
        w = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "lock"]
        check("holder scope with no cap: holder_max_mb is None, current still read",
              w[-1].get("holder_max_mb") is None and w[-1].get("holder_mem_mb") == 653, w[-1])
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, 0)
        os.write(fd, b"token=x pid=1 unit=- since=x label=uncapped\n")
        p = E.run(["--wait-sec", "1", "--", "true"], **fake)
        w = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "lock"]
        check("uncapped holder (unit=-): holder fields None, mem_avail_mb still logged, still 73",
              p.returncode == 73 and w[-1].get("mem_avail_mb") == 4321
              and w[-1].get("holder_mem_mb") is None and "holder_mem_mb" in w[-1], w[-1])
        # #2832: a holder whose record says it is in its memory wait (alive pid)
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, 0)
        os.write(fd, ("token=x pid=%d unit=%s since=x label=big phase=memory need_mb=3572 "
                      "max_mb=3072\n" % (os.getpid(), unit)).encode())
        p = E.run(["--wait-sec", "1", "--label", "small", "--", "true"], **fake)
        ev = E.events()
        w = [e for e in ev if e["event"] == "wait" and e.get("reason") == "lock"]
        r = [e for e in ev if e.get("reason") == "lock_timeout"]
        want = {"holder_phase": "memory", "holder_need_mb": 3572, "holder_max_mb": 3072,
                "holder_mem_mb": 0, "mem_avail_mb": 4321}
        check("#2832 wait/lock line: the holder is in its memory wait (phase, floor, cap, mem 0)",
              p.returncode == 73 and w and all(w[-1].get(k) == v for k, v in want.items()), w[-1:])
        check("#2832 lock_timeout line: the same fields",
              r and all(r[-1].get(k) == v for k, v in want.items()), r[-1:])
        note = "the holder's job has not started, it is waiting for memory (floor 3572 MB, available 4321 MB)"
        check("#2832 stderr names the holder's memory wait (wait and refuse lines)",
              p.stderr.count(note) == 2, p.stderr)
        # the same record from a holder that is gone: no memory-wait claim
        dead = subprocess.Popen(["true"])
        dead.wait()
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, 0)
        os.write(fd, ("token=x pid=%d unit=- since=x label=big phase=memory need_mb=3572 "
                      "max_mb=3072\n" % dead.pid).encode())
        p = E.run(["--wait-sec", "1", "--", "true"], **fake)
        w = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "lock"]
        check("#2832 phase=memory record of a dead pid: holder_phase run, no note",
              w[-1].get("holder_phase") == "run" and w[-1].get("holder_mem_mb") is None
              and "holder_need_mb" not in w[-1] and "waiting for memory" not in p.stderr, (w[-1], p.stderr))
        # a malformed floor in the record: the phase still shows, the number is None
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, 0)
        os.write(fd, ("token=x pid=%d unit=- since=x label=big phase=memory need_mb=12x "
                      "max_mb=3072\n" % os.getpid()).encode())
        p = E.run(["--wait-sec", "1", "--", "true"], **fake)
        w = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "lock"]
        check("#2832 malformed need_mb: holder_need_mb None, floor 'unknown' on stderr",
              w[-1].get("holder_phase") == "memory" and w[-1].get("holder_need_mb") is None
              and "floor unknown, available 4321 MB" in p.stderr, (w[-1], p.stderr))
        os.close(fd)

    # --- #2832 end to end: a real gate holder in its memory wait, a queued job
    # names it; once the holder is admitted the record drops phase=memory
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=3159)
        holder = subprocess.Popen([WRAPPER, "--max-mem", "3G", "--wait-sec", "20", "--label", "big",
                                   "--", "sleep", "2"], env=E.env(), stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True)
        hw = []
        t_end = time.monotonic() + 10
        while time.monotonic() < t_end and not hw:
            hw = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "memory"]
            time.sleep(0.05)
        with open(E.lock) as f:
            rec_wait = f.read()
        need = hw[0].get("need_mb") if hw else None
        p = E.run(["--max-mem", "2G", "--wait-sec", "1", "--label", "small", "--", "true"])
        w = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "lock"]
        check("#2832 e2e: the holder logs its memory wait and its record says phase=memory",
              bool(hw) and ("phase=memory need_mb=%s max_mb=3072" % need) in rec_wait, (hw, rec_wait))
        check("#2832 e2e: the queued job's wait line names the holder's memory wait",
              p.returncode == 73 and w and w[-1].get("holder_phase") == "memory"
              and w[-1].get("holder_need_mb") == need and w[-1].get("holder_mem_mb") == 0
              and w[-1].get("holder_max_mb") == 3072 and w[-1].get("mem_avail_mb") == 3159, w[-1:])
        check("#2832 e2e: stderr says floor and available",
              "waiting for memory (floor %s MB, available 3159 MB)" % need in p.stderr, p.stderr)
        write_meminfo(E.meminfo, 8000)
        st = []
        t_end = time.monotonic() + 10
        while time.monotonic() < t_end and not st:
            st = [e for e in E.events() if e["event"] == "start" and e.get("label") == "big"]
            time.sleep(0.05)
        with open(E.lock) as f:
            rec_run = f.read()
        p = E.run(["--max-mem", "2G", "--wait-sec", "1", "--label", "small2", "--", "true"])
        w = [e for e in E.events() if e["event"] == "wait" and e.get("reason") == "lock"]
        check("#2832 e2e: admitted holder: the record has no phase=memory",
              bool(st) and "phase=memory" not in rec_run and "label=big" in rec_run, (st, rec_run))
        check("#2832 e2e: a job queued behind the running holder sees holder_phase run",
              w and w[-1].get("label") == "small2" and w[-1].get("holder_phase") == "run"
              and "waiting for memory" not in p.stderr, (w[-1:], p.stderr))
        try:
            holder.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            holder.kill()
        check("#2832 e2e: the holder's job ran (exit 0)", holder.returncode == 0, holder.returncode)

    # --- lock exclusivity
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        fd = os.open(E.lock, os.O_RDWR | os.O_CREAT, 0o644)
        fcntl.flock(fd, fcntl.LOCK_EX)
        os.write(fd, b"pid=1 label=test-holder")
        marker = os.path.join(td, "ran")
        p = E.run(["--wait-sec", "1", "--", "touch", marker])
        check("held lock -> refused with 73", p.returncode == 73, "rc=%s" % p.returncode)
        check("lock-refused command did not run", not os.path.exists(marker))
        check("lock refusal names the holder", "test-holder" in p.stderr, p.stderr)
        check("lock refusal names the holder pid and that it is alive",
              "holder pid 1 (alive)" in p.stderr, p.stderr)
        rf = [e for e in E.events() if e.get("reason") == "lock_timeout"]
        check("lock_timeout line carries holder_pid/holder_alive",
              rf and rf[-1].get("holder_pid") == 1 and rf[-1].get("holder_alive") is True, rf)
        dead = subprocess.Popen(["true"])
        dead.wait()
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, 0)
        os.write(fd, ("token=x pid=%d unit=- since=x label=gone" % dead.pid).encode())
        p = E.run(["--wait-sec", "1", "--", "touch", marker])
        check("dead holder pid is named as NOT alive", p.returncode == 73
              and ("holder pid %d (NOT alive)" % dead.pid) in p.stderr, p.stderr)

        # HEAVY_JOB_ACTIVE alone is NOT trusted (lock held, but no token)
        p = E.run(["--wait-sec", "1", "--", "touch", marker], HEAVY_JOB_ACTIVE="1")
        check("ACTIVE=1 without a token -> normal call -> waits, refused 73",
              p.returncode == 73 and not os.path.exists(marker), "rc=%s" % p.returncode)
        p = E.run(["--wait-sec", "1", "--", "touch", marker], HEAVY_JOB_ACTIVE="1",
                  HEAVY_JOB_TOKEN="deadbeef")
        ev = E.events()
        check("ACTIVE=1 with a token the lock does not carry -> refused 73, nested_unverified logged",
              p.returncode == 73 and any(e["event"] == "nested_unverified"
                                         and e.get("reason") == "token_mismatch" for e in ev),
              "rc=%s" % p.returncode)

        # lock held AND the token matches, but the caller is NOT inside the
        # scope the record names (a descendant that escaped, or anyone with the env):
        # not verified -> a normal call -> waits for the lock -> 73, command not run
        tok = {"HEAVY_JOB_ACTIVE": "1", "HEAVY_JOB_TOKEN": "cafe1234"}

        def set_record(data):
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, 0)
            os.write(fd, data)

        def last_unverified():
            u = [e for e in E.events() if e["event"] == "nested_unverified"]
            return u[-1].get("reason") if u else None
        set_record(b"token=cafe1234 pid=1 unit=heavy-job-1-1 since=x label=outer\n")
        p = E.run(["--wait-sec", "1", "--", "touch", marker], **tok)
        check("token matches but caller not in the recorded scope -> not verified, refused 73",
              p.returncode == 73 and not os.path.exists(marker) and last_unverified() == "not_in_scope",
              (p.returncode, last_unverified()))
        set_record(b"token=cafe1234 pid=1 unit=- since=x label=outer\n")
        p = E.run(["--wait-sec", "1", "--", "touch", marker], **tok)
        check("record without a scope unit (uncapped holder) -> no_scope_unit, refused 73",
              p.returncode == 73 and last_unverified() == "no_scope_unit", (p.returncode, last_unverified()))
        # a record read must not truncate the token away (the old reader kept 300 chars)
        set_record(b"pid=1 label=" + b"x" * 1000 + b" unit=heavy-job-1-1 token=cafe1234\n")
        p = E.run(["--wait-sec", "1", "--", "true"], **tok)
        check("token after 1000 bytes of record is still found (not_in_scope, not token_mismatch)",
              last_unverified() == "not_in_scope", last_unverified())
        check("the token is never printed or logged",
              "cafe1234" not in p.stderr
              and not any("cafe1234" in json.dumps(e) for e in E.events()), p.stderr)
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)

        # lock not held any more (the outer job ended; a daemon kept the env)
        p = E.run(["--wait-sec", "1", "--", "true"], **tok)
        ev = E.events()
        check("ACTIVE+token but lock not held -> normal gated run (start/finish, lock_not_held)",
              p.returncode == 0 and ev[-1]["event"] == "finish" and ev[-2]["event"] == "start"
              and any(e.get("reason") == "lock_not_held" for e in ev), [e["event"] for e in ev[-4:]])

        # with the FAKE systemd-run there is no real scope, so a job calling the gate
        # again is NOT verified (the live section checks the verified path)
        inner = "%s --wait-sec 1 -- sh -c 'exit 6'" % WRAPPER
        p = E.run(["--wait-sec", "5", "--", "sh", "-c", inner])
        check("nested call outside a real scope: not verified, inner refused 73",
              p.returncode == 73 and last_unverified() == "not_in_scope", (p.returncode, p.stderr))

        # the lock record the gate writes: token FIRST; the job does not inherit the lock fd
        out = os.path.join(td, "job-view")
        p = E.run(["--", "sh", "-c", 'cat "$HEAVY_JOB_LOCK" > %s; echo >> %s; '
                   'ls -l /proc/$$/fd >> %s' % (out, out, out)])
        with open(out) as f:
            view = f.read()
        check("lock record starts with token=, names pid and unit",
              view.startswith("token=") and " pid=" in view and " unit=heavy-job-" in view, view[:200])
        check("the job does not hold the lock fd", E.lock not in view.split("\n", 1)[1], view)

        # two concurrent jobs must not overlap
        stamps = os.path.join(td, "stamps")
        job = ('python3 -c "import time,sys;f=open(sys.argv[1],\'a\');'
               'f.write(\'S %.3f\\n\'%time.time());f.flush();time.sleep(0.8);'
               'f.write(\'E %.3f\\n\'%time.time())" ' + stamps)
        procs = [subprocess.Popen([WRAPPER, "--wait-sec", "20", "--", "sh", "-c", job],
                                  env=E.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                 for _ in range(2)]
        rcs = [pr.wait(timeout=30) for pr in procs]
        with open(stamps) as f:
            lines = [l.split() for l in f if l.strip()]
        seq = [k for k, _ in lines]
        check("two concurrent jobs both succeed", rcs == [0, 0], str(rcs))
        check("jobs are serialized (S E S E, no overlap)", seq == ["S", "E", "S", "E"], str(seq))

    # --- FIFO ticket queue in front of the lock
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        qdir = os.path.join(td, ".heavy-job-queue")  # default: next to the lock
        order = os.path.join(td, "order")
        marker = os.path.join(td, "ran")

        def tickets():  # without the .place files of stopped waiters (see kept_places)
            try:
                return sorted(n for n in os.listdir(qdir) if not n.endswith(".place"))
            except OSError:
                return []

        def hold():
            fd = os.open(E.lock, os.O_RDWR | os.O_CREAT, 0o644)
            fcntl.flock(fd, fcntl.LOCK_EX)
            os.ftruncate(fd, 0)
            os.write(fd, b"pid=1 label=queue-holder")
            return fd

        def waiter(name, poll, wait_sec=30, preexec_fn=None, job=None):
            job = job or "echo %s >> %s; sleep 0.3" % (name, order)
            return subprocess.Popen([WRAPPER, "--wait-sec", str(wait_sec), "--label", name, "--",
                                     "sh", "-c", job], env=E.env(HEAVY_JOB_POLL_SEC=str(poll)),
                                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
                                    preexec_fn=preexec_fn)

        def last_line(label):
            ev = [e for e in E.events() if e.get("label") == label]
            return ev[-1] if ev else {}

        def wait_line(label, bound=10):
            end = time.monotonic() + bound
            while time.monotonic() < end:
                w = [e for e in E.events() if e["event"] == "wait" and e.get("label") == label]
                if w:
                    return w[-1]
                time.sleep(0.02)
            return None

        def read_order():
            try:
                with open(order) as f:
                    return f.read().split()
            except OSError:
                return []

        def put_ticket(ns, pid, label, start="auto", raw=None):
            os.makedirs(qdir, exist_ok=True)
            path = os.path.join(qdir, "%020d-%010d.ticket" % (ns, pid))
            if start == "auto":
                start = gate.proc_stat(pid)[1]
            with open(path, "w") as f:
                f.write(raw if raw is not None else
                        json.dumps({"pid": pid, "start": start, "label": label, "created": "x"}))
            return path

        # (1) A, B, C queue up behind a held lock, in that order. The LATER ones poll
        # FASTER (A 1.0s, B 0.5s, C 0.1s), so without the queue C would win the race.
        fd = hold()
        procs = []
        for name, poll in (("A", 1.0), ("B", 0.5), ("C", 0.1)):
            procs.append(waiter(name, poll))
            wait_line(name)  # its ticket exists before the next one arrives
        waits = {n: wait_line(n) for n in "ABC"}
        check("FIFO: wait lines carry the queue position A=1, B=2, C=3",
              [(waits[n] or {}).get("queue_pos") for n in "ABC"] == [1, 2, 3], waits)
        check("FIFO: C's wait line lists the labels ahead [A, B]",
              (waits["C"] or {}).get("ahead") == ["A", "B"], waits["C"])
        check("FIFO: three live tickets while they wait", len(tickets()) == 3, tickets())
        os.close(fd)
        outs = [p.communicate(timeout=30) for p in procs]
        rcs = [p.returncode for p in procs]
        check("FIFO: A, B, C all run (exit 0)", rcs == [0, 0, 0], rcs)
        check("FIFO: they acquire in arrival order A, B, C", read_order() == ["A", "B", "C"],
              read_order())
        check("FIFO: C's stderr prints its queue position",
              "queue position 3 (ahead: A, B)" in outs[2][1], outs[2][1])
        check("FIFO: no ticket left after all three ran", tickets() == [], tickets())

        # (2) a late arrival does not barge in when the lock is free but an older
        # live ticket exists: A2 (slow poll) is queued, the lock is released, and D
        # (fast poll) arrives while A2 has not polled yet
        os.remove(order)
        fd = hold()
        a2 = waiter("A2", 3.0)
        wait_line("A2")
        os.close(fd)
        d = waiter("D", 0.1)
        wd = wait_line("D")
        for p in (a2, d):
            p.communicate(timeout=30)
        check("no barging: D waited behind A2 (queue_pos 2, ahead [A2])",
              wd and wd.get("queue_pos") == 2 and wd.get("ahead") == ["A2"], wd)
        check("no barging: A2 ran before D although D polled faster and the lock was free",
              read_order() == ["A2", "D"] and a2.returncode == 0 and d.returncode == 0,
              (read_order(), a2.returncode, d.returncode))

        # (2b) deterministic: lock free, an older LIVE ticket -> not admitted, 73
        blocker = subprocess.Popen(["sleep", "30"])
        older = put_ticket(1, blocker.pid, "older-live")
        p = E.run(["--wait-sec", "1", "--label", "D2", "--", "touch", marker])
        rf = E.events()[-1]
        check("no barging: free lock + older live ticket -> refused 73, not run",
              p.returncode == 73 and not os.path.exists(marker), (p.returncode, p.stderr))
        check("no barging: refuse line says queue_pos 2 behind [older-live]",
              rf.get("reason") == "lock_timeout" and rf.get("queue_pos") == 2
              and rf.get("ahead") == ["older-live"], rf)
        check("no barging: the older live ticket is kept, D2's own ticket is gone",
              tickets() == [os.path.basename(older)], tickets())

        # (3) stale tickets do not block: the same ticket once its owner is dead
        blocker.kill()
        blocker.wait()
        t0 = time.monotonic()
        p = E.run(["--wait-sec", "5", "--", "touch", marker])
        check("stale ticket (dead pid) does not block: admitted at once",
              p.returncode == 0 and os.path.exists(marker) and time.monotonic() - t0 < 3,
              (p.returncode, p.stderr))
        check("stale ticket (dead pid) was removed", tickets() == [], tickets())
        os.remove(marker)
        zombie = subprocess.Popen(["sleep", "30"])
        put_ticket(2, zombie.pid, "zombie")
        zombie.kill()
        end = time.monotonic() + 5
        while time.monotonic() < end and not gone(zombie.pid):
            time.sleep(0.02)
        put_ticket(3, os.getpid(), "reused-pid", start="1")          # alive pid, other start time
        put_ticket(4, os.getpid() + 1, "garbage", start=None, raw="not json {")  # unreadable
        with open(os.path.join(qdir, ".tmp-%d-dead" % blocker.pid), "w") as f:
            f.write("half")                                          # dead writer's temp file
        p = E.run(["--wait-sec", "5", "--", "touch", marker])
        zombie.wait()
        check("zombie / reused-pid / unreadable tickets do not block",
              p.returncode == 0 and os.path.exists(marker), (p.returncode, p.stderr))
        check("... and are all removed, with the dead writer's temp file", tickets() == [],
              tickets())

        # the ticket is gone once the lock is taken (the job sees an empty queue)
        seen = os.path.join(td, "seen")
        p = E.run(["--", "sh", "-c", "ls -A %s > %s" % (qdir, seen)])
        with open(seen) as f:
            view = f.read()
        check("own ticket removed when the lock is acquired", p.returncode == 0 and view == "",
              view)

        # (4) the ticket is removed after a 73 timeout ...
        fd = hold()
        p = E.run(["--wait-sec", "1", "--label", "T73", "--", "true"])
        check("73 timeout -> no ticket left", p.returncode == 73 and tickets() == [],
              (p.returncode, tickets()))
        # ... and after SIGTERM of a waiter (a supervisor's 143)
        w = waiter("TERM", 0.1)
        wait_line("TERM")
        had = len(tickets())
        w.send_signal(15)
        w.communicate(timeout=10)
        rf = [e for e in E.events() if e.get("label") == "TERM"][-1]
        check("SIGTERM while queued -> exit 143, its ticket removed",
              had == 1 and w.returncode == 143 and tickets() == [], (had, w.returncode, tickets()))
        check("SIGTERM while queued -> refuse line reason=signal, exit 143",
              rf.get("event") == "refuse" and rf.get("reason") == "signal" and rf.get("exit") == 143, rf)
        # a SIGKILLed waiter cannot clean up: its leftover ticket must not block
        k = waiter("KILL", 0.1)
        wait_line("KILL")
        k.kill()
        k.communicate(timeout=10)
        left = tickets()
        os.close(fd)
        t0 = time.monotonic()
        p = E.run(["--wait-sec", "5", "--", "true"])
        check("SIGKILLed waiter's leftover ticket does not block the next job",
              len(left) == 1 and p.returncode == 0 and time.monotonic() - t0 < 3 and tickets() == [],
              (left, p.returncode, tickets()))

        # SIGINT (130) and SIGHUP (129) while queued, handler installed (not ignored)
        fd = hold()
        for signo, code, name in ((signal.SIGINT, 130, "INT"), (signal.SIGHUP, 129, "HUP")):
            w = waiter(name, 0.1)
            wait_line(name)
            had = len(tickets())
            w.send_signal(signo)
            w.communicate(timeout=10)
            rf = last_line(name)
            check("SIG%s while queued -> exit %d, ticket removed, refuse reason=signal" % (name, code),
                  had == 1 and w.returncode == code and tickets() == []
                  and rf.get("reason") == "signal" and rf.get("exit") == code,
                  (had, w.returncode, tickets(), rf))

        # an inherited SIG_IGN is kept (nohup / setsid jobs):
        # the waiter survives SIGHUP while queued and still runs in its turn
        os.remove(order)
        h = waiter("HUPIGN", 0.1, preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))
        wait_line("HUPIGN")
        h2 = waiter("AFTER", 0.1)
        wait_line("AFTER")
        h.send_signal(signal.SIGHUP)
        time.sleep(0.5)
        alive_after_hup = h.poll() is None and len(tickets()) == 2
        os.close(fd)
        for pr in (h, h2):
            pr.communicate(timeout=30)
        check("SIGHUP inherited as ignored: the waiter survives SIGHUP while queued",
              alive_after_hup, tickets())
        check("... and still runs in order before the later arrival",
              h.returncode == 0 and h2.returncode == 0 and read_order() == ["HUPIGN", "AFTER"],
              (h.returncode, h2.returncode, read_order()))

        # a live ticket that cannot be READ (EACCES here, like EIO/EMFILE) is not
        # deleted: judged by the pid in its name, it stays ahead while that pid lives
        if os.path.exists(marker):
            os.remove(marker)  # left by the zombie/reused-pid run above
        if AS_ROOT:
            print("  SKIP unreadable-ticket cases (%s)" % ROOT_SKIP)
        else:
            blocker = subprocess.Popen(["sleep", "30"])
            locked = put_ticket(5, blocker.pid, "locked")
            os.chmod(locked, 0)
            p = E.run(["--wait-sec", "1", "--label", "BEHIND", "--", "touch", marker])
            rf = last_line("BEHIND")
            check("unreadable ticket of a live pid: kept, counted ahead, 73, not run",
                  p.returncode == 73 and os.path.exists(locked) and not os.path.exists(marker)
                  and rf.get("ahead") == ["?unreadable"], (p.returncode, tickets(), rf))
            blocker.kill()
            blocker.wait()
            p = E.run(["--wait-sec", "5", "--", "touch", marker])
            check("unreadable ticket of a dead pid: removed, next job admitted",
                  p.returncode == 0 and os.path.exists(marker) and tickets() == [],
                  (p.returncode, tickets()))
            os.remove(marker)

        # labels read back from other tickets are sanitized before stderr/log
        blocker = subprocess.Popen(["sleep", "30"])
        put_ticket(6, blocker.pid, "evil\nlabel\x1b[31m\u00e1rv\u00edz " + "x" * 300)
        p = E.run(["--wait-sec", "0", "--label", "SAN", "--", "true"])
        blocker.kill()
        blocker.wait()
        el = (last_line("SAN").get("ahead") or [""])[0]
        check("foreign label sanitized: no whitespace/control chars, <= 100 chars, UTF-8 kept",
              p.returncode == 73 and len(el) == 100 and el.startswith("evil_label?[31m\u00e1rv\u00edz_x")
              and "\n" not in p.stderr.split("ahead: ", 1)[-1].split(";")[0]
              and "\x1b" not in p.stderr, (el, p.stderr))

        # exit 74 / queue_io_error: no ticket can be created at all ...
        with open(os.path.join(td, "plain"), "w") as f:
            f.write("x")
        p = E.run(["--", "touch", marker], HEAVY_JOB_QUEUE_DIR=os.path.join(td, "plain", "queue"))
        rf = E.events()[-1]
        check("queue dir under a plain file -> refused 74, not run, reason=queue_io_error",
              p.returncode == 74 and not os.path.exists(marker)
              and rf.get("event") == "refuse" and rf.get("reason") == "queue_io_error"
              and rf.get("exit") == 74, (p.returncode, rf))

        # ... or the queue breaks DURING the wait: 74, never 73 and never admitted
        fd = hold()
        w = waiter("RMDIR", 0.1, job="touch %s" % marker)
        wait_line("RMDIR")
        shutil.rmtree(qdir)
        w.communicate(timeout=10)
        rf = last_line("RMDIR")
        check("queue dir deleted during the wait -> 74 queue_io_error, not 73, not run",
              w.returncode == 74 and rf.get("reason") == "queue_io_error" and not os.path.exists(marker),
              (w.returncode, rf))
        if AS_ROOT:
            print("  SKIP inaccessible-queue-dir case (%s)" % ROOT_SKIP)
        else:
            w = waiter("CHMOD", 0.1, job="touch %s" % marker)
            wait_line("CHMOD")
            os.chmod(qdir, 0)
            try:
                w.communicate(timeout=10)
            finally:
                os.chmod(qdir, 0o700)
            rf = last_line("CHMOD")
            check("queue dir made inaccessible during the wait -> 74 queue_io_error, not run",
                  w.returncode == 74 and rf.get("reason") == "queue_io_error" and not os.path.exists(marker),
                  (w.returncode, rf))
        os.close(fd)

        # the queue directory is overridable (HEAVY_JOB_QUEUE_DIR)
        alt = os.path.join(td, "alt-queue")
        p = E.run(["--", "sh", "-c", "ls -A %s > %s" % (alt, seen)], HEAVY_JOB_QUEUE_DIR=alt)
        with open(seen) as f:
            view = f.read()
        check("HEAVY_JOB_QUEUE_DIR is used (created, empty while the job runs)",
              p.returncode == 0 and os.path.isdir(alt) and view == "", (p.stderr, view))

    # --- the cgroup cap handed to systemd-run is normalized to MB
    # (a bare number is MB for this gate but BYTES for systemd; '2g' is accepted here)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        argfile = os.path.join(td, "systemd-run.args")

        def scoped_args(extra):
            if os.path.exists(argfile):
                os.remove(argfile)
            p = E.run(extra + ["--", "sh", "-c", "exit 5"], FAKE_SR_ARGS=argfile)
            with open(argfile) as f:
                runs = f.read().split("----\n")
            return p.returncode, [l for l in runs[-2].splitlines() if l]  # last = the real job

        rc, args = scoped_args(["--max-mem", "1536", "--swap-max", "0"])
        check("scoped run still propagates the exit code (5)", rc == 5, "rc=%s" % rc)
        check("bare number --max-mem 1536 -> MemoryMax=1536M", "MemoryMax=1536M" in args, args)
        check("--swap-max 0 -> MemorySwapMax=0M", "MemorySwapMax=0M" in args, args)
        rc, args = scoped_args(["--max-mem", "2g", "--swap-max", "256m"])
        check("lowercase 2g -> MemoryMax=2048M", "MemoryMax=2048M" in args, args)
        check("lowercase 256m -> MemorySwapMax=256M", "MemorySwapMax=256M" in args, args)
        check("no raw user string reaches systemd",
              not any(a in ("MemoryMax=2g", "MemorySwapMax=256m") for a in args), args)

    # --- no cap, no job (unless --allow-uncapped, which is logged)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        marker = os.path.join(td, "ran")
        p = E.run(["--", "touch", marker], HEAVY_JOB_NO_SCOPE="1")
        ev = E.events()
        check("scope unavailable (NO_SCOPE=1) -> refused 77, not run", p.returncode == 77
              and not os.path.exists(marker), "rc=%s" % p.returncode)
        check("no_cap refuse line logged", ev and ev[-1]["event"] == "refuse"
              and ev[-1].get("reason") == "no_cap", ev)
        p = E.run(["--", "touch", marker], FAKE_SR_PROBE_RC="1")
        check("scope probe failing -> refused 77, not run", p.returncode == 77
              and not os.path.exists(marker), "rc=%s" % p.returncode)
        p = E.run(["--allow-uncapped", "--", "touch", marker], HEAVY_JOB_NO_SCOPE="1")
        ev = E.events()
        kinds = [e["event"] for e in ev]
        check("--allow-uncapped runs the job", p.returncode == 0 and os.path.exists(marker))
        check("--allow-uncapped is logged ('uncapped', start capped=false) and warned",
              "uncapped" in kinds and ev[-2].get("capped") is False and "WITHOUT" in p.stderr,
              (kinds, p.stderr))
        os.remove(marker)
        p = E.run(["--", "touch", marker])
        check("scope available -> runs capped (start capped=true)",
              p.returncode == 0 and E.events()[-2].get("capped") is True)

    # --- the lock file cannot be opened -> its own exit code (74), not a usage error
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        blocker = os.path.join(td, "plainfile")
        with open(blocker, "w") as f:
            f.write("x")
        marker = os.path.join(td, "ran")
        p = E.run(["--", "touch", marker], HEAVY_JOB_LOCK=os.path.join(blocker, "sub", "x.lock"))
        check("lock file unopenable -> refused 74, not run", p.returncode == 74
              and not os.path.exists(marker), "rc=%s" % p.returncode)
        check("lock_io_error refuse line logged", E.events()[-1].get("reason") == "lock_io_error")

    # --- a 137/143 death of a capped job gets ONE neutral line (no claim which)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        for sig, code, name in (("-9", 137, "SIGKILL"), ("-TERM", 143, "SIGTERM")):
            p = E.run(["--", "sh", "-c", "kill %s $$" % sig])
            lines = [l for l in p.stderr.split("\n") if "stopped by" in l]
            fin = E.events()[-1]
            want = ("the job was stopped by %s: either its memory cap or a sender outside the "
                    "gate; see journalctl --user -u %s.scope" % (name, fin.get("unit")))
            check("%s death -> exit %d, one neutral line" % (name, code),
                  p.returncode == code and len(lines) == 1 and lines[0].endswith(want), p.stderr)
            check("%s death: finish line says only the signal" % name,
                  fin.get("stopped_by_signal") == name and "likely_cap_oom" not in fin, fin)
        p = E.run(["--", "sh", "-c", "exit 3"])
        check("ordinary non-zero exit -> no stop line", p.returncode == 3 and "stopped by" not in p.stderr)

        # signals sent to the gate while the job runs: forwarded unless inherited as ignored
        started = os.path.join(td, "started")

        def run_and_signal(signo, job, preexec_fn=None):
            if os.path.exists(started):
                os.remove(started)
            g = subprocess.Popen([WRAPPER, "--", "sh", "-c", job], env=E.env(),
                                 stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
                                 preexec_fn=preexec_fn)
            end = time.monotonic() + 10
            while time.monotonic() < end and not os.path.exists(started):
                time.sleep(0.02)
            g.send_signal(signo)
            g.communicate(timeout=30)
            return g.returncode, E.events()[-1]

        rc, fin = run_and_signal(signal.SIGTERM, "touch %s; exec sleep 5" % started)
        check("SIGTERM to the gate during the run is forwarded: child dies, exit 143",
              rc == 143 and fin.get("forwarded_signals") == [signal.SIGTERM], (rc, fin))
        rc, fin = run_and_signal(signal.SIGHUP, "exec python3 -c %s" % shq(own_hup_job(started)),
                                 preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))
        check("SIGHUP inherited as ignored: SIGHUP to the gate during the run is not forwarded "
              "(a job with its own SIGHUP handler finishes with its own exit code 5)",
              rc == 5 and fin.get("event") == "finish" and not fin.get("forwarded_signals"),
              (rc, fin))
        sigign = os.path.join(td, "sigign")
        p = subprocess.run([WRAPPER, "--", "sh", "-c", "grep SigIgn /proc/self/status > %s" % sigign],
                           env=E.env(), capture_output=True, text=True,
                           preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))
        with open(sigign) as f:
            mask = int(f.read().split()[1], 16)
        check("SIGHUP inherited as ignored: the job itself inherits the ignore",
              p.returncode == 0 and mask & (1 << (signal.SIGHUP - 1)), hex(mask))

    # --- lock is released after a job, so the next one starts immediately
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        E.run(["--", "true"])
        t0 = time.monotonic()
        p = E.run(["--wait-sec", "5", "--", "true"])
        check("lock released after finish (next job immediate)",
              p.returncode == 0 and time.monotonic() - t0 < 3)
        fin = E.events()[-1]
        check("no fake cgroup: the scope is reported already_gone (stop rc 5)",
              fin.get("scope_stop") == "already_gone" and fin.get("scope_stop_rc") == 5, fin)

    # --- hermetic: the whole scope is stopped when the main process ends
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        cgfs = os.path.join(td, "cg")
        sclog = os.path.join(td, "systemctl.log")
        pidf = os.path.join(td, "bg.pid")
        fake = {"FAKE_CGFS": cgfs, "HEAVY_JOB_CGROUP_FS": cgfs, "FAKE_SC_LOG": sclog}
        job = 'sleep 34.927 >/dev/null 2>&1 & echo $! >> "$FAKE_CG_PROCS"; echo $! > %s; exit 0' % pidf
        p = E.run(["--", "sh", "-c", job], **fake)
        bg = read_pid(pidf)
        fin = E.events()[-1]
        with open(sclog) as f:
            calls = f.read()
        check("fake scope: backgrounded child is gone after the gate returns",
              p.returncode == 0 and bg and gone(bg), (p.returncode, bg))
        check("fake scope: lock is free after the gate returns", lock_free(E.lock))
        check("fake scope: systemctl --user stop <unit>.scope was called",
              ("stop %s.scope" % fin.get("unit")) in calls, calls)
        check("fake scope: finish line scope_stop=stopped with the survivor count",
              fin.get("scope_stop") == "stopped" and fin.get("scope_survivors", 0) >= 1, fin)

        # stop does nothing and the processes stay: bounded wait, then leftover, warned
        os.remove(pidf)
        t0 = time.monotonic()
        p = E.run(["--", "sh", "-c", job], FAKE_SC_STOP_NOOP="1",
                  HEAVY_JOB_STOP_WAIT_SEC="0.3", **fake)
        dt = time.monotonic() - t0
        bg = read_pid(pidf)
        fin = E.events()[-1]
        check("stubborn scope: finish line scope_stop=leftover with pids",
              fin.get("scope_stop") == "leftover" and bg in fin.get("scope_leftover_pids", []), fin)
        check("stubborn scope: WARNING printed", "could not be verified empty" in p.stderr, p.stderr)
        check("stubborn scope: the wait is bounded (<10s), lock still released",
              dt < 10 and lock_free(E.lock), "dt=%.2f" % dt)
        if bg and not gone(bg):
            os.kill(bg, 9)

        p = E.run(["--", "true"], FAKE_SC_FAIL="1", **fake)
        fin = E.events()[-1]
        check("systemctl unusable: scope_stop=unverified, WARNING printed, exit code kept",
              p.returncode == 0 and fin.get("scope_stop") == "unverified"
              and "could not be verified empty" in p.stderr, (fin, p.stderr))

    # --- LIVE: real transient scopes (skipped if the user manager cannot make one)
    live, why = live_scope_possible()
    if not live:
        print("  SKIP live scope tests (%s)" % why)
    else:
        with tempfile.TemporaryDirectory() as td:
            E = Env(td, live=True)
            pidf = os.path.join(td, "bg.pid")
            small = ["--max-mem", "200M", "--min-mb", "0"]

            # a job that backgrounds a long-lived child and exits at once
            t0 = time.monotonic()
            p = E.run(small + ["--", "sh", "-c", "sleep 31.927 & echo $! > %s; exit 0" % pidf])
            dt = time.monotonic() - t0
            bg = read_pid(pidf)
            fin = E.events()[-1]
            check("LIVE: sleep-30-and-exit job -> exit 0, the child is gone after the gate returns",
                  p.returncode == 0 and bg and gone(bg), (p.returncode, bg, p.stderr))
            check("LIVE: the lock is free after the gate returns", lock_free(E.lock))
            check("LIVE: finish line scope_stop=stopped, 1 survivor, promptly (<10s)",
                  fin.get("scope_stop") == "stopped" and fin.get("scope_survivors") == 1 and dt < 10,
                  (fin, dt))
            st = subprocess.run(["systemctl", "--user", "show", "-p", "ActiveState", "--value",
                                 fin.get("unit", "x") + ".scope"], capture_output=True, text=True)
            check("LIVE: the scope unit is no longer active", st.stdout.strip() != "active", st.stdout)

            # a ~20 MB job under a 2G cap gets the hint from the REAL memory.peak (sampled every 0.5 s)
            kernel = tuple(int(x) for x in os.uname().release.split("-")[0].split(".")[:2])
            if kernel < (5, 19):
                print("  SKIP LIVE cap hint (kernel %s has no cgroup memory.peak, needs >= 5.19)"
                      % os.uname().release)
            else:
                p = E.run(["--max-mem", "2G", "--min-mb", "0", "--", "python3", "-c",
                           "import time; b = bytearray(20 * 2**20); time.sleep(2)"])
                fin = E.events()[-1]
                check("LIVE: a small job under a 2G cap: finish line max_mem_hint 256M and the stderr note",
                      p.returncode == 0 and fin.get("max_mem_hint") == "256M"
                      and isinstance(fin.get("peak_mb"), int) and "--max-mem 256M is enough next time" in p.stderr,
                      (p.returncode, fin, p.stderr[-300:]))

            # a descendant that ignores SIGTERM: stop escalates to SIGKILL (TimeoutStopSec=5s)
            os.remove(pidf)
            t0 = time.monotonic()
            p = E.run(small + ["--", "sh", "-c",
                               '(trap "" TERM; exec sleep 32.927) & echo $! > %s; exit 0' % pidf])
            dt = time.monotonic() - t0
            bg = read_pid(pidf)
            fin = E.events()[-1]
            check("LIVE: SIGTERM-ignoring descendant is SIGKILLed, gone, lock free",
                  p.returncode == 0 and bg and gone(bg) and lock_free(E.lock), (p.returncode, bg))
            check("LIVE: that stop is bounded (4s <= dt < 20s), scope_stop=stopped",
                  4 <= dt < 20 and fin.get("scope_stop") == "stopped", (dt, fin))

            # a nohup'd gate (SIGHUP ignored) in a REAL scope: a SIGHUP to the gate
            # during the run does not reach the job, which exits with its own code
            started = os.path.join(td, "started")
            g = subprocess.Popen([WRAPPER] + small + ["--", "python3", "-c", own_hup_job(started)],
                                 env=E.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))
            end = time.monotonic() + 10
            while time.monotonic() < end and not os.path.exists(started):
                time.sleep(0.02)
            g.send_signal(signal.SIGHUP)
            g.wait(timeout=30)
            fin = E.events()[-1]
            check("LIVE: SIGHUP-ignoring gate: SIGHUP during the run not forwarded, job exit 5",
                  g.returncode == 5 and not fin.get("forwarded_signals"), (g.returncode, fin))

            # a plain job leaves nothing behind
            p = E.run(small + ["--", "true"])
            fin = E.events()[-1]
            check("LIVE: plain job -> scope already gone or empty, lock free",
                  p.returncode == 0 and fin.get("scope_stop") in ("already_gone", "empty")
                  and lock_free(E.lock), fin)

            # a genuine nested call inside a real scope is verified
            inner = "%s --wait-sec 1 -- sh -c 'exit 6'" % WRAPPER
            p = E.run(small + ["--wait-sec", "5", "--", "sh", "-c", inner])
            kinds = [e["event"] for e in E.events()]
            check("LIVE: nested call inside the real scope: verified, inner exit 6 comes through",
                  p.returncode == 6 and kinds[-2] == "nested", (p.returncode, kinds[-3:], p.stderr))
            inner = "%s -- sh -c 'kill -9 $$'" % WRAPPER
            p = E.run(small + ["--wait-sec", "5", "--", "sh", "-c", inner])
            check("LIVE: nested call: signal death -> 137", p.returncode == 137
                  and E.events()[-2]["event"] == "nested", p.returncode)
            inner = "%s -- sh -c 'exit 4'" % WRAPPER
            p = E.run(small + ["--wait-sec", "5", "--", "sh", "-c", inner])
            check("LIVE: nested call: exit 4 propagated", p.returncode == 4, p.returncode)
            # a verified nested call takes no queue ticket
            seen = os.path.join(td, "seen")
            inner = "%s -- sh -c 'ls -A %s > %s'" % (WRAPPER, os.path.join(td, ".heavy-job-queue"),
                                                     seen)
            p = E.run(small + ["--wait-sec", "5", "--", "sh", "-c", inner])
            with open(seen) as f:
                view = f.read()
            check("LIVE: verified nested call takes no queue ticket",
                  p.returncode == 0 and E.events()[-2]["event"] == "nested" and view == "",
                  (p.returncode, view))

            # an outsider holding the LIVE token (and ACTIVE=1) is not in the scope:
            # not verified, waits, refused 73; the message names the live holder
            outer = subprocess.Popen([WRAPPER] + small + ["--", "sleep", "4"], env=E.env(),
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            tok = None
            end = time.monotonic() + 10
            while time.monotonic() < end and not tok:
                tok = gate.read_record(E.lock).get("token") if not lock_free(E.lock) else None
                if not tok:
                    time.sleep(0.05)
            marker = os.path.join(td, "ran")
            p = E.run(small + ["--wait-sec", "1", "--", "touch", marker],
                      HEAVY_JOB_ACTIVE="1", HEAVY_JOB_TOKEN=tok or "none")
            u = [e for e in E.events() if e["event"] == "nested_unverified"]
            check("LIVE: live token outside the scope -> not_in_scope, refused 73, not run",
                  tok and p.returncode == 73 and not os.path.exists(marker)
                  and u and u[-1].get("reason") == "not_in_scope", (tok, p.returncode, u[-1:]))
            check("LIVE: refusal names the live holder pid as alive",
                  ("holder pid %d (alive)" % outer.pid) in p.stderr, p.stderr)
            # side lane switched off: a 200M call waits for the live holder as before
            p = E.run(small + ["--wait-sec", "1", "--label", "side-off", "--", "true"], HEAVY_JOB_SIDE_LANE="0")
            check("LIVE: side lane off (HEAVY_JOB_SIDE_LANE=0): a 200M call beside the live holder is refused 73, "
                  "no side lock file", p.returncode == 73 and not os.path.exists(E.lock + ".side")
                  and outer.poll() is None, (p.returncode, outer.poll()))
            # side lane against a REAL scope, switch unset (on by default): memory.current/max/stat of the live holder are read
            p = E.run(small + ["--wait-sec", "2", "--label", "side-live", "--", "true"],
                      HEAVY_JOB_SIDE_LANE=None)
            st = [e for e in E.events() if e["event"] == "start" and e.get("label") == "side-live"]
            check("LIVE: a 200M call runs beside the live holder (side lane, real cgroup headroom read)",
                  p.returncode == 0 and st and st[-1].get("side_lane") is True
                  and 0 < st[-1].get("beside_headroom_mb", 0) <= 200 and outer.poll() is None,
                  (p.returncode, st[-1:], outer.poll()))
            outer.wait(timeout=30)

    # a gate running INSIDE another heavy-job gate scope must never read stats
    # from, wait on or kill that outer scope (only its own <unit>.scope)
    with tempfile.TemporaryDirectory() as td:
        outer_cg = os.path.join(td, "heavy-job-111-1.scope")
        os.makedirs(outer_cg)
        victim = subprocess.Popen(["sleep", "30"])
        with open(os.path.join(outer_cg, "cgroup.procs"), "w") as f:
            f.write("%d\n" % victim.pid)
        with open(os.path.join(outer_cg, "memory.peak"), "w") as f:
            f.write("%d\n" % (777 * 1024 * 1024))
        kill_file = os.path.join(outer_cg, "cgroup.kill")
        open(kill_file, "w").close()
        saved = (gate.systemctl, gate.cgroup_dir_of)
        gate.systemctl = lambda *a: (5, "")  # show: nothing, stop: not loaded
        gate.cgroup_dir_of = lambda pid: outer_cg
        os.environ["HEAVY_JOB_STOP_WAIT_SEC"] = "0.3"
        try:
            out = gate.stop_scope("heavy-job-222-2", cg_hint=outer_cg)
            code, stats = gate.run_child(["sleep", "0.8"], dict(os.environ), unit="heavy-job-222-2")
        finally:
            gate.systemctl, gate.cgroup_dir_of = saved
            os.environ.pop("HEAVY_JOB_STOP_WAIT_SEC", None)
        with open(kill_file) as f:
            killed = f.read()
        alive = not gone(victim.pid)
        victim.kill()
        victim.wait()
        check("nested in an outer scope: stop_scope leaves the outer cgroup alone",
              killed == "" and alive and out.get("scope_stop") == "already_gone", (killed, alive, out))
        check("nested in an outer scope: run_child reads no stats from the outer cgroup",
              code == 0 and stats.get("peak_mb") is None, (code, stats))

    config_cases()
    cap_verification()
    max_sec_and_fairness()
    local_ok_field()
    short_lane()
    kept_places()
    file_modes_and_cmd_cut()
    side_lane()
    side_lane_nested()
    cap_hint()

    print()
    if fails:
        print("FAIL: %d check(s): %s" % (len(fails), ", ".join(fails)))
        return 1
    print("OK: all checks passed")
    return 0


def config_cases():
    """Paths derived from the store directory, and the defaults set from the
    environment (a flag wins; an invalid value is a usage error)."""
    # --- default paths: <install root>/store, or HEAVY_JOB_STORE
    saved = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith("HEAVY_JOB_")}
    try:
        want = os.path.join(ROOT, "store")
        check("config: default lock/log/queue live in <install root>/store",
              gate.lock_path() == os.path.join(want, ".heavy-job.lock")
              and gate.log_path() == os.path.join(want, "heavy-job-log.jsonl")
              and gate.queue_dir() == os.path.join(want, ".heavy-job-queue"),
              (gate.lock_path(), gate.log_path(), gate.queue_dir()))
        os.environ["HEAVY_JOB_STORE"] = "/somewhere/else"
        check("config: HEAVY_JOB_STORE moves all three",
              gate.lock_path() == "/somewhere/else/.heavy-job.lock"
              and gate.log_path() == "/somewhere/else/heavy-job-log.jsonl"
              and gate.queue_dir() == "/somewhere/else/.heavy-job-queue",
              (gate.lock_path(), gate.log_path(), gate.queue_dir()))
        os.environ.pop("HEAVY_JOB_STORE")
        real_which = gate.shutil.which
        gate.shutil.which = lambda name: None
        try:
            check("config: no systemd-run on PATH -> scope unavailable (77 path)", gate.scope_available() is False)
        finally:
            gate.shutil.which = real_which
    finally:
        os.environ.update(saved)

    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        store = os.path.join(td, "store")
        seen = os.path.join(td, "seen")
        p = E.run(["--", "sh", "-c", 'ls -A "$1" > "$2"', "sh", os.path.join(store, ".heavy-job-queue"), seen],
                  HEAVY_JOB_STORE=store, HEAVY_JOB_LOCK=None, HEAVY_JOB_LOG=None)
        try:
            with open(os.path.join(store, "heavy-job-log.jsonl")) as f:
                kinds = [json.loads(l)["event"] for l in f if l.strip()]
        except OSError:
            kinds = []
        check("config: a run under HEAVY_JOB_STORE writes the lock, the queue dir and the log there",
              p.returncode == 0 and os.path.exists(os.path.join(store, ".heavy-job.lock"))
              and os.path.isdir(os.path.join(store, ".heavy-job-queue")) and kinds == ["start", "finish"]
              and not os.path.exists(E.log), (p.returncode, p.stderr, kinds))

    # --- defaults from the environment
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=2800)
        small = ["--max-mem", "100M", "--wait-sec", "0"]
        p = E.run(small + ["--", "true"], HEAVY_JOB_MIN_MB="3000")
        check("config: HEAVY_JOB_MIN_MB=3000 with 2800 MB free -> 75", p.returncode == 75, p.returncode)
        check("config: ... the refuse line names need_mb 3000", E.events()[-1].get("need_mb") == 3000, E.events()[-1])
        p = E.run(small + ["--min-mb", "0", "--", "true"], HEAVY_JOB_MIN_MB="3000")
        check("config: the --min-mb flag wins over HEAVY_JOB_MIN_MB", p.returncode == 0, p.returncode)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=1400)
        p = E.run(["--min-mb", "0", "--wait-sec", "0", "--", "true"], HEAVY_JOB_MAX_MEM="1G")
        check("config: HEAVY_JOB_MAX_MEM=1G -> floor 1024 + 500 = 1524 > 1400 free -> 75",
              p.returncode == 75 and E.events()[-1].get("need_mb") == 1524, (p.returncode, E.events()[-1]))
        p = E.run(["--min-mb", "0", "--wait-sec", "0", "--", "true"], HEAVY_JOB_MAX_MEM="1G",
                  HEAVY_JOB_RESERVE_MB="100", HEAVY_JOB_SWAP_MAX="0")
        st = [e for e in E.events() if e["event"] == "start"]
        check("config: HEAVY_JOB_RESERVE_MB=100 -> floor 1124, admitted; cap 1024M and swap 0M from the env",
              p.returncode == 0 and st and st[-1].get("need_mb") == 1124 and st[-1].get("max_mem") == "1024M"
              and st[-1].get("swap_max") == "0M", (p.returncode, st[-1:]))
        p = E.run(["--min-mb", "0", "--max-mem", "100M", "--wait-sec", "0", "--", "true"], HEAVY_JOB_MAX_MEM="1G")
        st = [e for e in E.events() if e["event"] == "start"]
        check("config: the --max-mem flag wins over HEAVY_JOB_MAX_MEM",
              p.returncode == 0 and st[-1].get("max_mem") == "100M", st[-1:])
        fd = os.open(E.lock, os.O_RDWR | os.O_CREAT, 0o644)
        fcntl.flock(fd, fcntl.LOCK_EX)
        t0 = time.monotonic()
        p = E.run(["--min-mb", "0", "--max-mem", "100M", "--", "true"], HEAVY_JOB_WAIT_SEC="1")
        dt = time.monotonic() - t0
        os.close(fd)
        check("config: HEAVY_JOB_WAIT_SEC=1 bounds the lock wait (73 after ~1 s)",
              p.returncode == 73 and 0.9 <= dt < 5 and E.events()[-1].get("waited_sec", 99) < 3, (p.returncode, dt))
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        for var, val in (("HEAVY_JOB_MIN_MB", "abc"), ("HEAVY_JOB_MIN_MB", "-1"), ("HEAVY_JOB_WAIT_SEC", "x"),
                         ("HEAVY_JOB_MAX_MEM", "lots"), ("HEAVY_JOB_SWAP_MAX", "-5"),
                         ("HEAVY_JOB_RESERVE_MB", "-1"), ("HEAVY_JOB_RESERVE_MB", "1.5"),
                         ("HEAVY_JOB_AGENT", "bad name")):
            p = E.run(["--", "true"], **{var: val})
            check("config: invalid %s=%s -> usage error 64, named in the message" % (var, val),
                  p.returncode == 64 and var in p.stderr, (p.returncode, p.stderr[-200:]))
        check("config: nothing ran or was logged for the invalid env values", E.events() == [], E.events())


def cap_max_scenario(td, W):
    """The probe scope reports memory.max = "max" (MemoryMax accepted, not in
    effect): the gate must refuse 77 and not run the job. (ok, info)"""
    E = Env(td)
    marker = os.path.join(td, "ran")
    p = subprocess.run([W, "--", "touch", marker], env=E.env(FAKE_SR_MEMMAX="max"),
                       capture_output=True, text=True, timeout=30)
    ev = E.events()
    ok = (p.returncode == 77 and not os.path.exists(marker) and ev and ev[-1].get("reason") == "no_cap"
          and ev[-1].get("cap_probe") == "cap_not_in_effect")
    return ok, (p.returncode, ev[-1:], p.stderr[-300:])


def cap_verification():
    """The gate calls a job capped only after it saw a MemoryMax in effect."""
    # --- own_memory_max, the probe child's reader, on fake files
    with tempfile.TemporaryDirectory() as td:
        cg = os.path.join(td, "u.scope")
        os.makedirs(cg)
        proc = os.path.join(td, "proc")
        with open(proc, "w") as f:
            f.write("1:name=systemd:/x\n0::/u.scope\n")

        def mm(text):
            mf = os.path.join(cg, "memory.max")
            if text is None:
                if os.path.exists(mf):
                    os.remove(mf)
            else:
                with open(mf, "w") as f:
                    f.write(text)
            return gate.own_memory_max(td, proc)
        check("own_memory_max: a number -> (bytes, None)", mm("67108864\n") == (67108864, None), mm("67108864\n"))
        check("own_memory_max: 'max' -> (None, 'max')", mm("max\n") == (None, "max"), mm("max\n"))
        check("own_memory_max: no memory.max -> (None, 'missing')", mm(None) == (None, "missing"), mm(None))
        with open(proc, "w") as f:
            f.write("12:memory:/user.slice\n")
        check("own_memory_max: no unified (0::) line -> (None, 'no_unified_cgroup')",
              gate.own_memory_max(td, proc) == (None, "no_unified_cgroup"), gate.own_memory_max(td, proc))
        check("own_memory_max: unreadable /proc/self/cgroup -> (None, 'unreadable')",
              gate.own_memory_max(td, os.path.join(td, "nope")) == (None, "unreadable"))

    # --- through the gate, with the stand-in probe scope
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        marker = os.path.join(td, "ran")
        argfile = os.path.join(td, "sr.args")
        p = E.run(["--", "true"], FAKE_SR_ARGS=argfile)
        with open(argfile) as f:
            probe = f.read().split("----\n")[0].splitlines()
        st = [e for e in E.events() if e["event"] == "start"]
        check("cap: the probe sets a real cap (MemoryMax=64M) on a heavy-job-probe-* unit",
              "MemoryMax=64M" in probe and any(a.startswith("--unit=heavy-job-probe-") for a in probe), probe)
        check("cap: probe reads its MemoryMax back -> job runs, start line capped=true",
              p.returncode == 0 and st and st[-1].get("capped") is True, (p.returncode, st[-1:], p.stderr))
        check("argv: a systemd-run without --expand-environment gets no such flag (probe and job)",
              "--expand-environment=no" not in probe, probe)
        os.remove(argfile)
        p = E.run(["--label", "DESC", "--", "sh", "-c", "exit 0", "$$", "$HOME"], FAKE_SR_ARGS=argfile,
                  FAKE_SR_HELP="     --expand-environment=BOOL    Control expansion of environment variables")
        with open(argfile) as f:
            calls = [c.splitlines() for c in f.read().split("----\n") if c.strip()]
        check("argv: where systemd-run knows --expand-environment, probe and job pass =no before '--', "
              "and the job's own argv ($$, $HOME) is passed verbatim",
              p.returncode == 0 and len(calls) == 2
              and all("--expand-environment=no" in c[:c.index("--")] for c in calls)
              and calls[1][calls[1].index("--") + 1:] == ["sh", "-c", "exit 0", "$$", "$HOME"],
              (p.returncode, calls))
        check("argv: probe and job scopes carry a fixed --description (the label, not the argv) "
              "before '--', so systemd does not put the full command line in the journal",
              len(calls) == 2
              and "--description=heavy-job-gate memory-cap probe" in calls[0][:calls[0].index("--")]
              and "--description=heavy-job-gate: DESC" in calls[1][:calls[1].index("--")]
              and not any(a.startswith("--description") and "$HOME" in a for c in calls for a in c),
              calls)
        for memmax, detail in (("max", "none:max"), ("missing", "none:missing"),
                               ("1048576", "1048576"), ("garbage x", "none:garbage_x")):
            if os.path.exists(marker):
                os.remove(marker)
            p = E.run(["--", "touch", marker], FAKE_SR_MEMMAX=memmax)
            rf = E.events()[-1]
            check("cap: probe memory.max %r -> refused 77, not run, reason=no_cap, cap_probe=cap_not_in_effect"
                  % memmax,
                  p.returncode == 77 and not os.path.exists(marker) and rf.get("event") == "refuse"
                  and rf.get("reason") == "no_cap" and rf.get("cap_probe") == "cap_not_in_effect"
                  and rf.get("cap_probe_detail") == detail, (p.returncode, rf))
        check("cap: the refusal names the delegation problem",
              "not in effect" in p.stderr and "delegated" in p.stderr, p.stderr)
        p = E.run(["--allow-uncapped", "--", "touch", marker], FAKE_SR_MEMMAX="max")
        ev = E.events()
        un = [e for e in ev if e["event"] == "uncapped"]
        st = [e for e in ev if e["event"] == "start"]
        check("cap: not in effect + --allow-uncapped -> runs, logged uncapped (cap_probe), start capped=false",
              p.returncode == 0 and os.path.exists(marker) and un and un[-1].get("cap_probe") == "cap_not_in_effect"
              and st[-1].get("capped") is False and st[-1].get("unit") is None and "WITHOUT" in p.stderr,
              (p.returncode, un[-1:], st[-1:]))
        os.remove(marker)
        p = E.run(["--", "touch", marker], FAKE_SR_PROBE_RC="1")
        check("cap: probe scope cannot be created -> 77, cap_probe=probe_failed",
              p.returncode == 77 and E.events()[-1].get("cap_probe") == "probe_failed", E.events()[-1])
        p = E.run(["--", "touch", marker], HEAVY_JOB_NO_SCOPE="1")
        check("cap: HEAVY_JOB_NO_SCOPE=1 -> 77, cap_probe=disabled",
              p.returncode == 77 and E.events()[-1].get("cap_probe") == "disabled", E.events()[-1])

    # --- the mutant without the read-back check must be caught
    with tempfile.TemporaryDirectory() as mtd:
        W = mutant_wrapper(mtd, "cap-unchecked",
                           "            if val.isdigit() and int(val) == PROBE_CAP_MB * 1024 * 1024:\n",
                           "            if True:\n")
        if W is None:
            check("mutant cap-unchecked: applies to the gate source", False, "pattern not found")
        else:
            with tempfile.TemporaryDirectory() as td:
                ok, info = cap_max_scenario(td, W)
            check("mutant cap-unchecked: caught by cap_max_scenario (the mutant admits an unenforced cap)",
                  not ok, info)
    with tempfile.TemporaryDirectory() as td:
        ok, info = cap_max_scenario(td, WRAPPER)
        check("cap_max_scenario passes on the real gate", ok, info)

    # --- the lock-record label is sanitized like a ticket label
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        p = E.run(["--label", "evil\x1b[31mlabel\tx", "--", "true"])
        with open(E.lock) as f:
            rec = f.read()
        check("lock record label: control characters replaced, whitespace collapsed",
              p.returncode == 0 and "\x1b" not in rec and "label=evil?[31mlabel_x" in rec, rec)

    # --- SIGTERM while waiting for MEMORY (after the queue): refuse line, 143, not run
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=500)
        marker = os.path.join(td, "ran")
        g = subprocess.Popen([WRAPPER, "--min-mb", "2000", "--max-mem", "100M", "--wait-sec", "30",
                              "--label", "MEMSIG", "--", "touch", marker], env=E.env(),
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        end = time.monotonic() + 10
        while time.monotonic() < end and not any(e["event"] == "wait" and e.get("reason") == "memory"
                                                  for e in E.events()):
            time.sleep(0.02)
        g.send_signal(signal.SIGTERM)
        _, err = g.communicate(timeout=10)
        rf = E.events()[-1]
        check("SIGTERM during the memory wait -> exit 143, not run, refuse reason=signal phase=memory, lock free",
              g.returncode == 143 and not os.path.exists(marker) and rf.get("event") == "refuse"
              and rf.get("reason") == "signal" and rf.get("phase") == "memory" and lock_free(E.lock)
              and "Traceback" not in err, (g.returncode, rf, err[-300:]))

    # --- LIVE: on this host the real probe must see its cap (skipped without a user manager)
    live, why = live_scope_possible()
    if live:
        check("LIVE: scope_probe() verifies a real MemoryMax here", gate.scope_probe() == (True, None, None),
              gate.scope_probe())
    else:
        print("  SKIP live cap probe (%s)" % why)


_LIVE = []


def live_scope_possible():
    """(True, None) when the LIVE sections can run: a real user scope can be
    created AND the cap set on it is in effect (the gate's own probe). A host
    where the memory controller is not delegated to the user manager (some CI
    runners) can create a scope, but every gated run there is refused 77, so
    the LIVE checks are skipped with that reason instead of failing."""
    if os.environ.get("HEAVY_JOB_TEST_NO_LIVE") == "1":
        return False, "HEAVY_JOB_TEST_NO_LIVE=1"
    if not _LIVE:
        try:
            ok = subprocess.run(["systemd-run", "--user", "--scope", "--quiet", "--collect", "true"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=20).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            ok = False
        if not ok:
            _LIVE.append((False, "no systemd --user scope here"))
        else:
            probed, pwhy, detail = gate.scope_probe()
            _LIVE.append((True, None) if probed else
                         (False, "a user scope works but its MemoryMax is not in effect: %s %s"
                          % (pwhy, detail or "")))
    return _LIVE[0]


def local_ok_field():
    """--local-ok TEXT: validated, and stamped on every log line of the run (also a refusal)."""
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        for args, why in ((["--local-ok"], "without a value"), (["--local-ok", ""], "empty"),
                          (["--local-ok", "   "], "blank"), (["--local-ok", "x" * 201], "201 chars")):
            p = E.run(args + ["--", "true"])
            check("local-ok usage: %s -> 64" % why, p.returncode == 64, (p.returncode, p.stderr[-200:]))
        check("local-ok usage: nothing logged for the usage errors", E.events() == [], E.events())
        p = E.run(["--", "true"])
        check("local-ok absent: the log lines carry no local_ok",
              p.returncode == 0 and all("local_ok" not in e for e in E.events()) and E.events(), E.events())
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        p = E.run(["--local-ok", " browser bridge ", "--", "true"])
        ev = E.events()
        check("local-ok: start and finish lines carry the trimmed text",
              p.returncode == 0 and {e["event"] for e in ev} >= {"start", "finish"}
              and all(e.get("local_ok") == "browser bridge" for e in ev), ev)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, avail_mb=1000)
        p = E.run(["--min-mb", "2000", "--wait-sec", "0", "--local-ok", "live dashboard", "--", "true"])
        ev = E.events()
        check("local-ok: a refusal line carries it too",
              p.returncode == 75 and ev and all(e.get("local_ok") == "live dashboard" for e in ev), ev)
    with tempfile.TemporaryDirectory() as mtd:
        W = mutant_wrapper(mtd, "local-ok-not-logged", '    if LOCAL_OK:\n        rec["local_ok"] = LOCAL_OK\n', "")
        if W is None:
            check("mutant local-ok-not-logged: applies to the gate source", False, "pattern not found")
        else:
            with tempfile.TemporaryDirectory() as td:
                E = Env(td)
                p = subprocess.run([W, "--local-ok", "bridge", "--", "true"], env=E.env(),
                                   capture_output=True, text=True, timeout=30)
                check("mutant local-ok-not-logged: caught", not any("local_ok" in e for e in E.events()) and
                      p.returncode == 0, E.events())


def max_sec_and_fairness():
    """--max-sec (runtime ceiling, exit 76) and --agent (no back-to-back lock
    for the same agent while someone else waits)."""
    # --- usage
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        for args, why in ((["--max-sec", "0"], "--max-sec 0"), (["--max-sec", "abc"], "--max-sec abc"),
                          (["--max-sec", "-3"], "--max-sec -3"), (["--max-sec"], "--max-sec without a value"),
                          (["--agent", "bad name"], "--agent with a space"), (["--agent", "-x"], "--agent -x"),
                          (["--agent", "a" * 65], "--agent of 65 chars")):
            p = E.run(args + ["--", "true"])
            check("max-sec/agent usage: %s -> 64" % why, p.returncode == 64, (p.returncode, p.stderr[-200:]))
        p = E.run(["--", "true"], HEAVY_JOB_AGENT="bad name")
        check("max-sec/agent usage: invalid HEAVY_JOB_AGENT -> 64", p.returncode == 64, p.returncode)
        check("max-sec/agent usage: nothing ran or was logged for the usage errors", E.events() == [], E.events())
        p = E.run(["--max-sec", "1", "--agent", "worker-1.b_c", "--", "true"])
        check("max-sec/agent usage: valid --max-sec 1 --agent worker-1.b_c accepted", p.returncode == 0, p.stderr)

    # --- --max-sec: not reached -> the command's own code, no ceiling marks
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        p = E.run(["--max-sec", "30", "--", "sh", "-c", "exit 7"])
        ev = E.events()
        st = [e for e in ev if e["event"] == "start"][-1]
        fin = ev[-1]
        check("max-sec not reached: own exit code 7 kept", p.returncode == 7, p.returncode)
        check("max-sec not reached: start line names max_sec 30, finish line has no max_sec_exceeded",
              st.get("max_sec") == 30 and "max_sec_exceeded" not in fin and fin.get("exit") == 7, (st, fin))
        p = E.run(["--", "sh", "-c", "sleep 1.5; exit 3"])
        st = [e for e in E.events() if e["event"] == "start"][-1]
        check("no --max-sec: a 1.5 s job runs to its own end (3), start line has no max_sec / agent",
              p.returncode == 3 and "max_sec" not in st and "agent" not in st, (p.returncode, st))

    # --- --max-sec: exceeded, the whole (fake) scope is stopped, exit 76
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        cgfs = os.path.join(td, "cg")
        sclog = os.path.join(td, "systemctl.log")
        pidf = os.path.join(td, "bg.pid")
        fake = {"FAKE_CGFS": cgfs, "HEAVY_JOB_CGROUP_FS": cgfs, "FAKE_SC_LOG": sclog}
        job = 'sleep 33.94 >/dev/null 2>&1 & echo $! >> "$FAKE_CG_PROCS"; echo $! > %s; wait' % pidf
        t0 = time.monotonic()
        p = E.run(["--max-sec", "1", "--label", "MAXSEC", "--", "sh", "-c", job], **fake)
        dt = time.monotonic() - t0
        bg = read_pid(pidf)
        fin = E.events()[-1]
        with open(sclog) as f:
            calls = f.read()
        check("max-sec exceeded: exit 76", p.returncode == 76, (p.returncode, p.stderr))
        check("max-sec exceeded: stopped promptly (1 s ceiling, < 8 s in all)", 0.9 <= dt < 8, "dt=%.2f" % dt)
        check("max-sec exceeded: the scope was stopped, the backgrounded child is gone",
              ("stop %s.scope" % fin.get("unit")) in calls and bg and gone(bg), (calls, bg))
        check("max-sec exceeded: finish line exit 76, max_sec_exceeded, max_sec 1, killed_exit 137",
              fin.get("event") == "finish" and fin.get("exit") == 76 and fin.get("max_sec_exceeded") is True
              and fin.get("max_sec") == 1 and fin.get("killed_exit") == 137, fin)
        check("max-sec exceeded: one finish line, lock free afterwards",
              [e["event"] for e in E.events()].count("finish") == 1 and lock_free(E.lock), E.events())
        check("max-sec exceeded: stderr says STOPPED and 76, not the outside-signal text",
              "STOPPED" in p.stderr and "exit 76" in p.stderr and "sender outside the gate" not in p.stderr, p.stderr)

    # --- --max-sec: no scope teardown possible (stop is rc 5): SIGTERM, then SIGKILL after the grace
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        t0 = time.monotonic()
        p = E.run(["--max-sec", "1", "--", "sh", "-c", "exec sleep 34.94"])
        dt = time.monotonic() - t0
        fin = E.events()[-1]
        check("max-sec, no fake cgroup: SIGTERM ends the job, exit 76, killed_exit 143",
              p.returncode == 76 and fin.get("killed_exit") == 143 and dt < 5, (p.returncode, fin, dt))
        ign = "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(35)"
        t0 = time.monotonic()
        p = E.run(["--max-sec", "1", "--", "python3", "-c", ign])
        dt = time.monotonic() - t0
        fin = E.events()[-1]
        check("max-sec, SIGTERM ignored: SIGKILL after the grace, exit 76, killed_exit 137",
              p.returncode == 76 and fin.get("killed_exit") == 137, (p.returncode, fin))
        check("max-sec, SIGTERM ignored: bounded (>= 1 + grace - 0.5, < 12 s)",
              1 + gate.KILL_GRACE_SEC - 0.5 <= dt < 12, "dt=%.2f" % dt)
        # a job that exits 0 on SIGTERM is still reported as cut off (76), its own code kept as killed_exit
        soft = "import signal,sys,time; signal.signal(signal.SIGTERM, lambda *a: sys.exit(0)); time.sleep(35)"
        p = E.run(["--max-sec", "1", "--", "python3", "-c", soft])
        fin = E.events()[-1]
        check("max-sec: a job that exits 0 on the SIGTERM is still 76, killed_exit 0 kept in the log",
              p.returncode == 76 and fin.get("killed_exit") == 0 and fin.get("max_sec_exceeded") is True,
              (p.returncode, fin))

    # --- fairness
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        qdir = os.path.join(td, ".heavy-job-queue")
        order = os.path.join(td, "order")

        def tickets():
            try:
                return sorted(os.listdir(qdir))
            except OSError:
                return []

        def hold(record):
            fd = os.open(E.lock, os.O_RDWR | os.O_CREAT, 0o644)
            fcntl.flock(fd, fcntl.LOCK_EX)
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, 0)
            os.write(fd, record)
            return fd

        def set_record(record):
            with open(E.lock, "wb") as f:
                f.write(record)

        def waiter(name, agent=None, poll=0.1, wait_sec=30, job=None, extra_env=None):
            args = [WRAPPER, "--wait-sec", str(wait_sec), "--label", name]
            if agent:
                args += ["--agent", agent]
            job = job or "echo %s >> %s; sleep 0.3" % (name, order)
            env = E.env(HEAVY_JOB_POLL_SEC=str(poll), **(extra_env or {}))
            return subprocess.Popen(args + ["--", "sh", "-c", job], env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)

        def wait_line(label, bound=10, since=0):
            """The newest wait line of `label` among the log lines from index `since` on
            (labels repeat across the scenarios, so an older run's line must not count)."""
            end = time.monotonic() + bound
            while time.monotonic() < end:
                w = [e for e in E.events()[since:] if e["event"] == "wait" and e.get("label") == label]
                if w:
                    return w[-1]
                time.sleep(0.02)
            return None

        def read_order():
            try:
                with open(order) as f:
                    return f.read().split()
            except OSError:
                return []

        def run_queue(record, first, second):
            """Lock held with `record`; `first` then `second` queue up; release; their run order."""
            if os.path.exists(order):
                os.remove(order)
            fd = hold(record)
            procs = []
            for name, agent in (first, second):
                n = len(E.events())
                procs.append(waiter(name, agent))
                wait_line(name, since=n)
            os.close(fd)
            for pr in procs:
                pr.communicate(timeout=30)
            return read_order(), [pr.returncode for pr in procs]

        def put_ticket(ns, pid, info):
            os.makedirs(qdir, exist_ok=True)
            path = os.path.join(qdir, "%020d-%010d.ticket" % (ns, pid))
            info = dict({"pid": pid, "start": gate.proc_stat(pid)[1], "created": "x"}, **info)
            with open(path, "w") as f:
                f.write(json.dumps(info))
            return path

        # the lock record names agent A (A's job runs / ran last). A2 (agent A)
        # queues FIRST, B1 SECOND: B1 goes first, A2 does not re-take back-to-back
        o, rcs = run_queue(b"token=t pid=1 unit=- since=x label=A1 agent=A\n", ("A2", "A"), ("B1", None))
        check("fair: after A's job, B1 (queued later) runs before A2", o == ["B1", "A2"] and rcs == [0, 0],
              (o, rcs))
        wb = wait_line("B1")
        check("fair: B1's wait line: queue position 1, nothing ahead (A2 is deferred)",
              wb.get("queue_pos") == 1 and wb.get("ahead") == [], wb)
        # the same with an untagged A2: plain FIFO, A2 first
        o, rcs = run_queue(b"token=t pid=1 unit=- since=x label=A1 agent=A\n", ("A2", None), ("B1", None))
        check("fair control: untagged A2 keeps its FIFO place (A2, B1)", o == ["A2", "B1"], o)
        # a record without agent (an untagged holder): FIFO even for tagged A2
        o, rcs = run_queue(b"token=t pid=1 unit=- since=x label=A1\n", ("A2", "A"), ("B1", "B"))
        check("fair control: untagged last holder -> FIFO (A2, B1)", o == ["A2", "B1"], o)
        # the last holder is B: A2 is not deferred, B1 (agent B) is -> A2, B1
        o, rcs = run_queue(b"token=t pid=1 unit=- since=x label=B0 agent=B\n", ("A2", "A"), ("B1", "B"))
        check("fair: last holder B -> A2 first, B1 (agent B) is the one that waits", o == ["A2", "B1"], o)
        # HEAVY_JOB_AGENT works like --agent
        if os.path.exists(order):
            os.remove(order)
        fd = hold(b"token=t pid=1 unit=- since=x label=A1 agent=A\n")
        a2 = waiter("A2env", extra_env={"HEAVY_JOB_AGENT": "A"})
        wait_line("A2env")
        b1 = waiter("B1env")
        wait_line("B1env")
        os.close(fd)
        for pr in (a2, b1):
            pr.communicate(timeout=30)
        check("fair: HEAVY_JOB_AGENT=A defers like --agent A (B1env, A2env)",
              read_order() == ["B1env", "A2env"], read_order())

        # end to end through real gate runs: A1 (agent A) runs; A2 (agent A) then B1
        # (agent B) queue up behind it -> A1, B1, A2; the lock record of each run names its agent
        if os.path.exists(order):
            os.remove(order)
        set_record(b"")
        a1 = waiter("A1", "A", job="echo A1 >> %s; sleep 1.5" % order)
        end = time.monotonic() + 10
        while time.monotonic() < end and "agent=A" not in open(E.lock).read():
            time.sleep(0.02)
        rec_a = gate.read_record(E.lock)
        n = len(E.events())
        a2 = waiter("A2", "A")
        wait_line("A2", since=n)
        n = len(E.events())
        b1 = waiter("B1", "B")
        wait_line("B1", since=n)
        for pr in (a1, a2, b1):
            pr.communicate(timeout=30)
        check("fair end to end: A1 then B1 then A2 (A does not re-take while B waits)",
              read_order() == ["A1", "B1", "A2"] and [a1.returncode, a2.returncode, b1.returncode] == [0, 0, 0],
              read_order())
        check("fair: a tagged run writes agent=A into the lock record, after the label",
              rec_a.get("agent") == "A" and rec_a.get("label") == "A1" and "token" in rec_a, rec_a)
        p = E.run(["--label", "UNT", "--", "true"])
        check("fair: an untagged run writes no agent into the lock record",
              "agent" not in gate.read_record(E.lock) and gate.read_record(E.lock).get("label") == "UNT",
              gate.read_record(E.lock))
        st = [e for e in E.events() if e["event"] == "start" and e.get("label") == "B1"][-1]
        check("fair: the start line of a tagged run names its agent", st.get("agent") == "B", st)

        # ticket content: "fair": 1 always, "agent" only when tagged
        fd = hold(b"token=t pid=1 unit=- since=x label=X\n")
        t1 = waiter("TAG", "A")
        wait_line("TAG")
        t2 = waiter("NOTAG")
        wait_line("NOTAG")
        bodies = {}
        for name in tickets():
            with open(os.path.join(qdir, name)) as f:
                b = json.loads(f.read())
            bodies[b["label"]] = b
        t1.send_signal(15)
        t2.send_signal(15)
        t1.communicate(timeout=10)
        t2.communicate(timeout=10)
        os.close(fd)
        check("fair: tickets carry fair=1; agent only on the tagged one",
              bodies.get("TAG", {}).get("fair") == 1 and bodies["TAG"].get("agent") == "A"
              and bodies.get("NOTAG", {}).get("fair") == 1 and "agent" not in bodies["NOTAG"], bodies)

        # a deferred ticket yields only to tickets that know the rule (fair: 1)
        marker = os.path.join(td, "ran")
        set_record(b"token=t pid=1 unit=- since=x label=A1 agent=A\n")
        blocker = subprocess.Popen(["sleep", "30"])
        newer = put_ticket(time.time_ns() + 10 ** 12, blocker.pid, {"label": "aware", "fair": 1})
        p = E.run(["--wait-sec", "1", "--agent", "A", "--label", "DEF", "--", "touch", marker])
        rf = E.events()[-1]
        check("fair: deferred A waits for a younger fair-aware ticket -> 73, not run, ahead [aware]",
              p.returncode == 73 and not os.path.exists(marker) and rf.get("ahead") == ["aware"]
              and rf.get("queue_pos") == 2, (p.returncode, rf))
        os.remove(newer)
        put_ticket(time.time_ns() + 10 ** 12, blocker.pid, {"label": "oldgate"})
        p = E.run(["--wait-sec", "2", "--agent", "A", "--", "touch", marker])
        check("fair: deferred A does NOT wait for a younger ticket of an older gate (no fair key): runs",
              p.returncode == 0 and os.path.exists(marker), (p.returncode, p.stderr))
        os.remove(marker)
        for name in tickets():
            os.remove(os.path.join(qdir, name))

        # an untagged new caller skips an OLDER deferred ticket, but not an older non-deferred one
        set_record(b"token=t pid=1 unit=- since=x label=A1 agent=A\n")
        put_ticket(1, blocker.pid, {"label": "olderA", "fair": 1, "agent": "A"})
        p = E.run(["--wait-sec", "2", "--label", "U", "--", "touch", marker])
        check("fair: last holder A -> an older ticket of agent A is skipped, U runs",
              p.returncode == 0 and os.path.exists(marker), (p.returncode, p.stderr))
        os.remove(marker)
        set_record(b"token=t pid=1 unit=- since=x label=B0 agent=B\n")
        p = E.run(["--wait-sec", "1", "--label", "U2", "--", "touch", marker])
        rf = E.events()[-1]
        check("fair: last holder B -> the older agent-A ticket is ahead, U2 refused 73",
              p.returncode == 73 and not os.path.exists(marker) and rf.get("ahead") == ["olderA"], (p.returncode, rf))
        blocker.kill()
        blocker.wait()

    # --- LIVE: a real transient scope is stopped by --max-sec
    live, why = live_scope_possible()
    if not live:
        print("  SKIP live --max-sec test (%s)" % why)
        return
    with tempfile.TemporaryDirectory() as td:
        E = Env(td, live=True)
        pidf = os.path.join(td, "bg.pid")
        t0 = time.monotonic()
        p = E.run(["--max-mem", "200M", "--min-mb", "0", "--max-sec", "1", "--", "sh", "-c",
                   "sleep 35.94 & echo $! > %s; wait" % pidf])
        dt = time.monotonic() - t0
        bg = read_pid(pidf)
        fin = E.events()[-1]
        st = subprocess.run(["systemctl", "--user", "show", "-p", "ActiveState", "--value",
                             fin.get("unit", "x") + ".scope"], capture_output=True, text=True)
        check("LIVE max-sec: exit 76, the child is gone, the scope is not active, lock free",
              p.returncode == 76 and bg and gone(bg) and st.stdout.strip() != "active" and lock_free(E.lock),
              (p.returncode, bg, st.stdout, p.stderr))
        check("LIVE max-sec: bounded (< 15 s), finish line max_sec_exceeded",
              dt < 15 and fin.get("max_sec_exceeded") is True and fin.get("exit") == 76, (dt, fin))


# --- the short lane (--max-sec <= 300 goes before long jobs)

JOB_SH = """#!/bin/sh
# job.sh NAME STAMPS [SEC]: wall-clock start/end stamps, for the run order and overlap
echo "S $(date +%s.%N) $1" >> "$2"
sleep "${3:-0.3}"
echo "E $(date +%s.%N) $1" >> "$2"
"""

def finish(procs, bound=90):
    for p in procs:
        try:
            p.communicate(timeout=bound)
        except subprocess.TimeoutExpired:
            p.kill()
            p.communicate()


class Q:
    """One short-lane scenario: a temp lock, queue and log (Env), a job that stamps
    its run, and gate calls through the wrapper W (the real one or a mutant copy)."""

    def __init__(self, td, W, avail_mb=6000, **env):
        self.W = W
        self.E = Env(td, avail_mb=avail_mb)
        self.stamps = os.path.join(td, "stamps")
        self.job = os.path.join(td, "job.sh")
        with open(self.job, "w") as f:
            f.write(JOB_SH)
        os.chmod(self.job, 0o755)
        self.extra = env
        self.fd = None

    def env(self, **extra):
        return self.E.env(**dict(self.extra, **extra))

    def argv(self, name, wait_sec=30, args=(), sec=None):
        return [self.W, "--wait-sec", str(wait_sec), "--label", name] + list(args) + \
            ["--", self.job, name, self.stamps] + ([str(sec)] if sec else [])

    def start(self, name, wait_sec=30, args=(), **extra):
        n = len(self.E.events())
        p = subprocess.Popen(self.argv(name, wait_sec, args), env=self.env(**extra),
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        p.wl = self.wait_line(name, since=n)
        return p

    def wait_line(self, label, since=0, bound=10):
        end = time.monotonic() + bound
        while time.monotonic() < end:
            w = [e for e in self.E.events()[since:] if e["event"] == "wait" and e.get("label") == label
                 and e.get("reason") == "lock"]
            if w:
                return w[0]
            time.sleep(0.02)
        return {}

    def line(self, label, kind, reason=None):
        ev = [e for e in self.E.events() if e.get("label") == label and e["event"] == kind
              and (reason is None or e.get("reason") == reason)]
        return ev[-1] if ev else {}

    def hold(self):
        self.fd = os.open(self.E.lock, os.O_RDWR | os.O_CREAT, 0o644)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        os.ftruncate(self.fd, 0)
        os.write(self.fd, b"token=t pid=1 unit=- since=x label=holder\n")

    def release(self):
        os.close(self.fd)
        self.fd = None

    def runs(self):
        """[(name, start, end)] of the jobs that ran, in start order."""
        try:
            with open(self.stamps) as f:
                lines = [l.split() for l in f]
        except OSError:
            return []
        starts, out = {}, []
        for parts in lines:
            if len(parts) != 3:
                continue
            kind, t, name = parts
            if kind == "S":
                starts.setdefault(name, []).append(float(t))
            elif starts.get(name):
                out.append((name, starts[name].pop(0), float(t)))
        return sorted(out, key=lambda r: r[1])

    def order(self):
        return [r[0] for r in self.runs()]

    def serial(self):
        """Never two jobs at once: every job starts after the previous one ended."""
        r = self.runs()
        return all(r[i + 1][1] >= r[i][2] for i in range(len(r) - 1))


def lane_overtake(td, W, s_sec=300):
    """L (no --max-sec) queues first, S (--max-sec s_sec) second: S runs first."""
    q = Q(td, W)
    q.hold()
    l = q.start("L")
    s = q.start("S", args=["--max-sec", str(s_sec)])
    q.release()
    finish([l, s])
    st = q.line("S", "start")
    return q.order(), s.wl, st, q.line("L", "start"), q.serial(), [l.returncode, s.returncode]


def lane_limit(td, W):
    """L, then S1..S4 (short): S1, S2, S3 overtake L; the 4th does not."""
    q = Q(td, W)
    q.hold()
    procs = [q.start("L", wait_sec=20)]
    procs += [q.start("S%d" % i, wait_sec=20, args=["--max-sec", "60"]) for i in range(1, 5)]
    q.release()
    finish(procs)
    o = q.order()
    k = [q.line(n, "start").get("short_streak") for n in ("S1", "S2", "S3", "S4")]
    ok = (o == ["S1", "S2", "S3", "L", "S4"] and k == [1, 2, 3, None] and q.serial()
          and [p.returncode for p in procs] == [0] * 5
          and "short_streak" not in gate.read_record(q.E.lock))
    return ok, (o, k, [p.returncode for p in procs])


def lane_count_started(td, W):
    """L waits; S1 (short, needs more memory than there is) overtakes it, takes
    the lock and is refused 75 without starting; S2, S3, S4 (short) follow. S1
    must not count: S2, S3, S4 are the three that pass L, then L runs."""
    q = Q(td, W, avail_mb=1000)
    small = ["--max-mem", "100M", "--min-mb", "0"]   # floor 600 MB: admitted
    q.hold()
    procs = [q.start("L", wait_sec=30, args=small)]
    procs.append(q.start("S1", wait_sec=8, args=["--max-sec", "60", "--max-mem", "100M",
                                                 "--min-mb", "2000"]))   # floor 2000 MB: 75
    procs += [q.start("S%d" % i, wait_sec=30, args=small + ["--max-sec", "60"]) for i in (2, 3, 4)]
    q.release()
    finish(procs)
    o = q.order()
    k = [q.line(n, "start").get("short_streak") for n in ("S2", "S3", "S4")]
    rcs = [p.returncode for p in procs]
    ok = (rcs == [0, 75, 0, 0, 0] and q.line("S1", "refuse").get("reason") == "memory_timeout"
          and o == ["S2", "S3", "S4", "L"] and k == [1, 2, 3] and q.serial())
    return ok, (o, k, rcs)


def fc_unreadable_record(td, W):
    """A queued waiter whose lock record becomes unreadable: 74, not 73, not run."""
    q = Q(td, W)
    marker = os.path.join(td, "ran")
    q.hold()
    w = subprocess.Popen([W, "--wait-sec", "5", "--label", "W", "--", "touch", marker],
                         env=q.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    q.wait_line("W")
    os.chmod(q.E.lock, 0)
    finish([w])
    os.chmod(q.E.lock, 0o600)
    q.release()
    rf = q.line("W", "refuse")
    return (w.returncode == 74 and rf.get("reason") == "queue_io_error" and "lock record" in rf.get("error", "")
            and not os.path.exists(marker)), (w.returncode, rf)


def mutant_wrapper(td, name, old, new, count=1):
    """A copy of the gate with ONE rule broken (old -> new), and its wrapper.
    None if the source does not contain `old` exactly `count` times."""
    with open(GATE) as f:
        src = f.read()
    if src.count(old) != count:
        return None
    d = os.path.join(td, "mutant-" + name)
    os.makedirs(d)
    with open(os.path.join(d, "heavy-job-gate.py"), "w") as f:
        f.write(src.replace(old, new))
    shutil.copy(WRAPPER, os.path.join(d, "heavy-job-gate.sh"))
    return os.path.join(d, "heavy-job-gate.sh")


def place_order(td, W, back="same", age=0):
    """A waits, then B; A is stopped by SIGTERM (its agent was restarted). back: A returns with its own --agent
    ("same"), with another one ("other") or not at all (None). age: seconds the kept place is made older."""
    q = Q(td, W)
    qd = os.path.join(os.path.dirname(q.E.lock), ".heavy-job-queue")

    def places():
        return [os.path.join(qd, n) for n in os.listdir(qd) if n.endswith(".place")]
    q.hold()
    a = q.start("A", args=["--agent", "ann"])
    b = q.start("B", args=["--agent", "bob"])
    a.send_signal(signal.SIGTERM)
    finish([a])
    for p in places():
        os.utime(p, (time.time() - age,) * 2)
    again = [q.start("A", args=["--agent", "ann" if back == "same" else "eve"])] if back else []
    q.release()
    t0 = time.monotonic()
    finish([b] + again)
    return (q.order(), a.returncode, again[0].wl.get("kept_place_sec") if again else None, len(places()),
            time.monotonic() - t0, q.serial())


def kept_places():
    def scenario(*args, **kw):
        with tempfile.TemporaryDirectory() as td:
            return place_order(td, *args, **kw)

    o, rc, sec, left, _, serial = scenario(WRAPPER)
    check("kept place: a stopped and re-queued job runs before the one that came after it (A, B), its place is used up",
          o == ["A", "B"] and rc == 143 and isinstance(sec, int) and left == 0 and serial, (o, rc, sec, left))
    o, _, sec, left, _, _ = scenario(WRAPPER, back="other")
    check("kept place: the same label from another agent queues at the end (B, A)",
          o == ["B", "A"] and sec is None and left == 1, (o, sec, left))
    o, _, _, _, dt, _ = scenario(WRAPPER, back=None)
    check("kept place: nobody waits for a job that does not come back", o == ["B"] and dt < 5, (o, dt))
    o, _, sec, left, _, _ = scenario(WRAPPER, age=gate.PLACE_KEEP_SEC + 60)
    check("kept place: an expired one gives no place and is removed (B, A)",
          o == ["B", "A"] and sec is None and left == 0, (o, sec, left))
    with tempfile.TemporaryDirectory() as mtd:
        W = mutant_wrapper(mtd, "no-place", "            keep_place(ticket)\n", "            queue_leave(ticket)\n")
        check("mutant no-place: the stopped job goes to the end (B, A)", W and scenario(W)[0] == ["B", "A"], W)


def short_lane():
    def scenario(fn, *args):
        with tempfile.TemporaryDirectory() as td:
            return fn(td, *args)

    # --- short lane
    o, wl, st, lst, serial, rcs = scenario(lane_overtake, WRAPPER, 300)
    check("short lane: a short job (--max-sec 300) queued after a long one runs first (S, L), one at a time",
          o == ["S", "L"] and serial and rcs == [0, 0] and wl.get("queue_pos") == 1
          and wl.get("short") is True, (o, wl, serial, rcs))
    check("short lane: the short start line says short, passed [L], short_streak 1; the long one has none",
          st.get("short") is True and st.get("passed") == ["L"] and st.get("short_streak") == 1
          and "short" not in lst and "passed" not in lst, (st, lst))
    o, wl, st, lst, serial, rcs = scenario(lane_overtake, WRAPPER, 301)
    check("short lane: --max-sec 301 is long: no overtaking (L, S)", o == ["L", "S"] and serial
          and "short" not in st, (o, st))
    ok, info = scenario(lane_limit, WRAPPER)
    check("short lane: S1, S2, S3 overtake the waiting L; the 4th short does NOT (S1 S2 S3 L S4), "
          "never two at once, the long run resets the count", ok, info)
    ok, info = scenario(lane_count_started, WRAPPER)
    check("short lane: a short job refused 75 (never started) does not count: S2 S3 S4 pass L, then L",
          ok, info)

    # --- invariant: exactly one job at a time, also in a mixed burst with nothing held
    with tempfile.TemporaryDirectory() as td:
        q = Q(td, WRAPPER)
        procs = []
        for name, args in (("L1", ()), ("S1", ("--max-sec", "60")), ("L2", ()),
                           ("S2", ("--max-sec", "60")), ("S3", ("--max-sec", "300")), ("L3", ())):
            procs.append(subprocess.Popen(q.argv(name, 30, args, sec=0.2), env=q.env(),
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        finish(procs)
        r = q.runs()
        check("invariant: a burst of 6 mixed short/long calls all run, never two at once (timestamps)",
              [p.returncode for p in procs] == [0] * 6 and len(r) == 6 and q.serial(), r)

    # --- the new failure path fails closed
    if AS_ROOT:
        print("  SKIP unreadable-lock-record case and its mutant (%s)" % ROOT_SKIP)
    else:
        ok, info = scenario(fc_unreadable_record, WRAPPER)
        check("fail closed: an unreadable lock record (the short-lane counter) -> 74, not 73, not run",
              ok, info)
    # --- mutants: each rule broken on its own must be caught by its test
    mutants = (
        ("lane-off", "    return isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= SHORT_MAX_SEC\n",
         "    return False\n", 1, lane_overtake, (300,)),
        ("lane-boundary", "1 <= v <= SHORT_MAX_SEC", "1 <= v < SHORT_MAX_SEC", 1, lane_overtake, (300,)),
        ("lane-no-limit",
         '    return not (k >= SHORT_OVERTAKE_MAX and rec.get("short_passed") in live)\n',
         "    return True\n", 1, lane_limit, ()),
        ("lane-no-count", '                streak = int(prev.get("short_streak", "0")) + 1\n',
         "                streak = 1\n", 1, lane_limit, ()),
        ("lane-count-unstarted", "    wait_tail = carry_tail\n", "    wait_tail = lane_tail\n", 1,
         lane_count_started, ()),
        ("fc-record-read", "read_record(lp, strict=True)", "read_record(lp)", 1, fc_unreadable_record, ()),
    )
    with tempfile.TemporaryDirectory() as mtd:
        for name, old, new, count, fn, args in mutants:
            if AS_ROOT and fn is fc_unreadable_record:
                continue
            W = mutant_wrapper(mtd, name, old, new, count)
            if W is None:
                check("mutant %s: applies to the gate source" % name, False, "pattern not found")
                continue
            res = scenario(fn, W, *args)
            if fn is lane_overtake:
                caught = res[0] != ["S", "L"]
            else:
                caught = not res[0]
            check("mutant %s: caught by %s" % (name, fn.__name__), caught, res)


def file_modes_and_cmd_cut():
    """The lock, the tickets and the log are the user's own (0600, queue dir
    0700) whatever the umask; the log keeps only the program name and a short
    prefix of the arguments (a token can be passed in argv)."""
    def mode(path):
        return stat.S_IMODE(os.lstat(path).st_mode)

    def run022(E, args, **extra):
        return subprocess.run([WRAPPER] + args, env=E.env(**extra), capture_output=True, text=True,
                              timeout=30, preexec_fn=lambda: os.umask(0o022))

    secret = "SECRET-TOKEN-0123456789abcdef"
    prefix = 32                      # gate.CMD_LOG_PREFIX
    log_cap = 5 * 1024 * 1024        # gate.LOG_MAX_BYTES
    check("the gate's cut and log cap are the ones measured here",
          getattr(gate, "CMD_LOG_PREFIX", None) == prefix and getattr(gate, "LOG_MAX_BYTES", None) == log_cap)
    prog = shutil.which("true") or "/bin/true"
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        qdir = os.path.join(td, ".heavy-job-queue")
        p = run022(E, ["--label", "MODES", "--", prog, "--opt", "x" * 40, secret])
        check("modes: plain run exit 0", p.returncode == 0, p.stderr)
        check("modes: the lock is created 0600 under umask 022", mode(E.lock) == 0o600, oct(mode(E.lock)))
        check("modes: the log is created 0600 under umask 022", mode(E.log) == 0o600, oct(mode(E.log)))
        check("modes: the queue dir is created 0700 under umask 022",
              os.path.isdir(qdir) and mode(qdir) == 0o700, oct(mode(qdir)) if os.path.isdir(qdir) else "missing")
        with open(E.log) as f:
            raw = f.read()
        cmds = [e.get("cmd") for e in E.events() if "cmd" in e]
        want = "true " + ("--opt " + "x" * 40)[:prefix] + "..."
        check("cmd cut: every logged cmd is the program name + a %d-char prefix of the arguments"
              % prefix, cmds and all(c == want for c in cmds), (cmds, want))
        check("cmd cut: the argument past the prefix (a token) is nowhere in the log", secret not in raw)
        summary = getattr(gate, "cmd_summary", lambda c: None)
        check("cmd cut: a command without arguments is logged as its program name",
              summary([prog]) == "true" and summary(["a/b", "c"]) == "b c")

        # a ticket written while waiting behind a held lock is 0600
        fd = os.open(E.lock, os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX)
        w = subprocess.Popen([WRAPPER, "--wait-sec", "5", "--label", "TICKET", "--", "true"],
                             env=E.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             preexec_fn=lambda: os.umask(0o022))
        seen = None
        end = time.monotonic() + 10
        while time.monotonic() < end and seen is None:
            for n in os.listdir(qdir):
                if n.endswith(".ticket"):
                    try:
                        seen = mode(os.path.join(qdir, n))
                    except OSError:
                        pass
            time.sleep(0.02)
        os.close(fd)
        w.wait(timeout=30)
        check("modes: a queue ticket is 0600 under umask 022", seen == 0o600 and w.returncode == 0,
              (oct(seen) if seen is not None else None, w.returncode))

    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        # an older, wider log is narrowed; a full one is rotated once to <log>.1
        with open(E.log, "w") as f:
            f.write("x" * log_cap)
        os.chmod(E.log, 0o644)
        p = run022(E, ["--", "true"])
        check("log: an existing 0644 log over the size cap is rotated to .1 (0600) and a new 0600 log started",
              p.returncode == 0 and os.path.exists(E.log + ".1") and os.path.getsize(E.log + ".1") == log_cap
              and mode(E.log + ".1") == 0o600 and mode(E.log) == 0o600
              and 0 < os.path.getsize(E.log) < 10000,
              (p.returncode, os.path.getsize(E.log), oct(mode(E.log))))

        # the lock and the log are never opened through a symlink
        target = os.path.join(td, "elsewhere")
        with open(target, "w") as f:
            f.write("keep")
        os.chmod(target, 0o644)
        lk = os.path.join(td, "sym.lock")
        os.symlink(target, lk)
        lg = os.path.join(td, "sym.log")
        os.symlink(target, lg)
        p = run022(E, ["--", "true"], HEAVY_JOB_LOCK=lk, HEAVY_JOB_LOG=lg)
        with open(target) as f:
            body = f.read()
        check("symlinked lock -> refused 74, the target neither written nor re-moded; log not followed",
              p.returncode == 74 and body == "keep" and mode(target) == 0o644, (p.returncode, body, p.stderr))

    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        # an older, wider lock is narrowed to 0600
        with open(E.lock, "w"):
            pass
        os.chmod(E.lock, 0o644)
        p = run022(E, ["--", "true"])
        check("modes: an existing 0644 lock is narrowed to 0600", p.returncode == 0 and mode(E.lock) == 0o600,
              (p.returncode, oct(mode(E.lock)), p.stderr))
        # a FIFO at the lock path is not a regular file: refused 74, nothing run
        fifo = os.path.join(td, "fifo.lock")
        os.mkfifo(fifo, 0o600)
        marker = os.path.join(td, "ran")
        p = run022(E, ["--", "touch", marker], HEAVY_JOB_LOCK=fifo)
        check("FIFO at the lock path -> refused 74 (not a regular file), job not run",
              p.returncode == 74 and not os.path.exists(marker) and "regular file" in p.stderr,
              (p.returncode, p.stderr))


MB = 1024 * 1024


class SL(Q):
    """A side-lane scenario: Q plus a fake cgroup fs, and a fake MAIN holder
    (the lock held by the test, its record naming a fake scope with a 2048 MB
    cap and the given usage: headroom = 2048 - (cur - file))."""

    def __init__(self, td, W, avail_mb, cur_mb=448, file_mb=0, stat=True, switch="1"):
        cgfs = os.path.join(td, "cg")
        Q.__init__(self, td, W, avail_mb=avail_mb, FAKE_CGFS=cgfs, HEAVY_JOB_CGROUP_FS=cgfs,
                   HEAVY_JOB_SIDE_LANE=switch)  # switch=None: unset
        self.unit = "heavy-job-1-1"
        self.scope = os.path.join(cgfs, "fake", self.unit + ".scope")
        os.makedirs(self.scope)
        for name, body in (("memory.current", "%d\n" % (cur_mb * MB)), ("memory.max", "%d\n" % (2048 * MB)),
                           ("memory.stat", "anon %d\nfile %d\n" % ((cur_mb - file_mb) * MB, file_mb * MB))):
            if name != "memory.stat" or stat:
                with open(os.path.join(self.scope, name), "w") as f:
                    f.write(body)

    def hold(self):
        self.fd = os.open(self.E.lock, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        os.ftruncate(self.fd, 0)
        os.write(self.fd, ("token=t pid=1 unit=%s since=x label=holder\n" % self.unit).encode())

    def release(self):
        """A real holder releases only after its job, and so its scope, ended: the fake scope goes
        first. The next holder rewrites the record only after it left the queue, so a waiter can
        read this holder's record in between; with the scope still there it was admitted beside a
        holder that was gone (#2967 and #2876 CI, sl_fifo; HEAVYJOBFIFO1120)."""
        shutil.rmtree(self.scope)
        Q.release(self)

    def go(self, name, args=(), sec=0.3, wait_sec=30):
        """Start a gate call without waiting for its wait line (a side-lane job has none)."""
        return subprocess.Popen(self.argv(name, wait_sec, args, sec=sec), env=self.env(),
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)

    def until(self, cond, bound=8.0):
        end = time.monotonic() + bound
        while time.monotonic() < end and not cond():
            time.sleep(0.05)
        return cond()

    def release_at(self, after=1.5):
        """Release the main lock after `after` s; returns the wall-clock release time."""
        time.sleep(after)
        t = time.time()
        self.release()
        return t

    def ran_before(self, name, t):
        return any(n == name and s < t for n, s, _ in self.runs())


SMALL = ["--max-mem", "1G", "--min-mb", "0"]


def sl_admit(td, W, switch="1"):
    """Holder headroom 2048 - (648 - 200) = 1600; K (1G) needs 1024 + 1600 + 1000 = 3624 <= 5000: K
    runs beside the holder; D (default flags, queued FIRST) still waits for the
    main lock and runs only after the release."""
    q = SL(td, W, avail_mb=5000, cur_mb=648, file_mb=200, switch=switch)  # 200 MB of it page cache
    q.hold()
    d = q.go("D")
    q.wait_line("D")
    k = q.go("K", SMALL)
    done = q.until(lambda: q.line("K", "finish"))
    t = q.release_at(0.2)
    finish([d, k])
    st = q.line("K", "start")
    ok = (bool(done) and q.ran_before("K", t) and not q.ran_before("D", t)
          and [d.returncode, k.returncode] == [0, 0]
          and st.get("side_lane") is True and st.get("need_mb") == 3624 and st.get("beside") == "holder"
          and st.get("beside_headroom_mb") == 1600 and "side_lane" not in q.line("D", "start"))
    return ok, (q.runs(), t, st, [d.returncode, k.returncode])


def sl_switch_off(td, W, switch="0"):
    """The switch 0 (or any value but "1"), everything else as in sl_admit: a 200M call
    beside the live holder waits for the main lock exactly as on develop (a
    "lock" wait line, its ticket without "side", started only after the
    release, no side_lane in its start line), and no <lock>.side file is created."""
    q = SL(td, W, avail_mb=5000, cur_mb=648, file_mb=200, switch=switch)
    q.hold()
    k = q.go("K", ["--max-mem", "200M", "--min-mb", "0"])
    wl = q.wait_line("K")
    qd = os.path.join(td, ".heavy-job-queue")
    tickets = []
    for n in os.listdir(qd) if os.path.isdir(qd) else []:
        try:
            with open(os.path.join(qd, n)) as f:
                tickets.append(json.load(f))
        except (OSError, ValueError):
            pass
    t = q.release_at(1.0)
    finish([k])
    st = q.line("K", "start")
    ok = (k.returncode == 0 and bool(wl) and not q.ran_before("K", t) and bool(st)
          and "side_lane" not in st and len(tickets) == 1 and "side" not in tickets[0]
          and not any(os.path.exists(q.E.lock + s) for s in (".side", ".side2", ".side3")))
    return ok, (q.runs(), t, wl, tickets, st, os.path.exists(q.E.lock + ".side"), k.returncode)


def sl_off_main_floor(td, W):
    """Switch 0: the main floor does not read the side lock. The test holds
    <lock>.side with a record whose scope cannot be measured (on: +1024);
    D (2G, --min-mb 0) needs 2048 + 500 = 2548 <= 3000 and starts at once."""
    q = SL(td, W, avail_mb=3000, switch="0")
    sfd = os.open(q.E.lock + ".side", os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(sfd, fcntl.LOCK_EX)
    os.write(sfd, b"token=t pid=1 unit=heavy-job-2-2 since=x label=side\n")
    try:
        d = q.go("D", ["--min-mb", "0"])
        finish([d])
    finally:
        os.close(sfd)
    ok = d.returncode == 0 and q.line("D", "start") and not q.line("D", "wait", "memory")
    return ok, (d.returncode, q.line("D", "wait", "memory"))


def sl_short(td, W):
    """The same, but MemAvailable 3000 < 3624: K must NOT start beside the
    holder; it runs in its main-lane turn after the release (no side_lane)."""
    q = SL(td, W, avail_mb=3000)
    q.hold()
    k = q.go("K", SMALL)
    q.wait_line("K")
    t = q.release_at(1.5)
    finish([k])
    st = q.line("K", "start")
    ok = k.returncode == 0 and not q.ran_before("K", t) and st and "side_lane" not in st
    return ok, (q.runs(), t, st, k.returncode)


def sl_unreadable(td, W, what):
    """Plenty of memory, but `what` is unreadable while the holder runs: the
    holder's memory.stat ("stat"), or MemAvailable ("meminfo", restored before
    the release). K must not start beside the holder."""
    q = SL(td, W, avail_mb=6000, stat=(what != "stat"))
    if what == "meminfo":
        os.rename(q.E.meminfo, q.E.meminfo + ".off")
    q.hold()
    k = q.go("K", SMALL)
    q.wait_line("K")
    time.sleep(1.5)
    if what == "meminfo":
        os.rename(q.E.meminfo + ".off", q.E.meminfo)
    t = q.release_at(0)
    finish([k])
    ok = k.returncode == 0 and not q.ran_before("K", t) and "side_lane" not in q.line("K", "start")
    return ok, (q.runs(), t, k.returncode)


def sl_fifo(td, W):
    """FIFO inside the side lane: K1 (1G, needs 3624) is queued first and does
    not fit into 3000 MB; K2 (256M, needs 2856) would fit, but must not pass K1.
    Neither starts beside the holder; after the release K1 then K2, one at a time."""
    q = SL(td, W, avail_mb=3000)
    # HEAVYJOBMUTFLAKE1218: K1's failed side attempt holds a slot lock for an instant every round, and a held slot
    # whose record names no measurable scope counts as SIDE_MAX_MB (fail closed). A K2 round that met it saw
    # need 3880 > 3000, so under load the sl-no-fifo mutant could miss every round of the window (CI run
    # 50390985563; 3 of 50 loaded runs had a missed first round). Each slot file keeps the record of an ended side
    # job (the gate does not clear it); here that record names a measured scope with 0 headroom, so a slot held
    # for an instant counts 0, and the memory K2 sees no longer depends on the timing of K1's rounds.
    idle = os.path.join(os.path.dirname(q.scope), "heavy-job-3-3.scope")
    os.makedirs(idle)
    for name, body in (("memory.current", "%d\n" % (512 * MB)), ("memory.max", "%d\n" % (512 * MB)),
                       ("memory.stat", "anon %d\nfile 0\n" % (512 * MB))):
        with open(os.path.join(idle, name), "w") as f:
            f.write(body)
    for s in (".side", ".side2", ".side3"):
        sfd = os.open(q.E.lock + s, os.O_RDWR | os.O_CREAT, 0o600)
        os.write(sfd, b"token=t pid=1 unit=heavy-job-3-3 since=x label=ended\n")
        os.close(sfd)
    q.hold()
    k1 = q.go("K1", SMALL)
    q.wait_line("K1")
    k2 = q.go("K2", ["--max-mem", "256M", "--min-mb", "0"])
    q.wait_line("K2")
    t = q.release_at(1.5)
    finish([k1, k2])
    ok = ([k1.returncode, k2.returncode] == [0, 0] and q.order() == ["K1", "K2"]
          and not q.ran_before("K1", t) and not q.ran_before("K2", t) and q.serial())
    return ok, (q.runs(), t, [k1.returncode, k2.returncode])


def sl_slots(td, W, avail_mb, names, sec=1.5):
    """Small jobs (1G) arrive one by one beside the holder (headroom 1600), each runs `sec` seconds
    (the cases that need several at once pass a longer one: a start takes up to ~0.9 s on a loaded host).
    Returns (q, run table {name: (start, end)}) after the holder is released and all ended."""
    q = SL(td, W, avail_mb=avail_mb)
    q.hold()
    ps = []
    for n in names:
        ps.append(q.go(n, SMALL, sec=sec))
        q.until(lambda n=n: q.line(n, "start") or q.line(n, "wait"))
    q.until(lambda: all(q.line(n, "finish") for n in names), bound=15)
    q.release_at(0.1)
    finish(ps)
    return q, {n: (s, e) for n, s, e in q.runs()}, [p.returncode for p in ps]


def sl_three_beside(td, W):
    """SIDE_SLOTS = 3: K1..K3 run at the same time beside the holder (K3 needs 1024 + 1600 + 2 x 1024 +
    1000 = 5672 <= 8000); K4 has no free slot and starts only after one of them ended."""
    q, r, rc = sl_slots(td, W, 8000, ["K1", "K2", "K3", "K4"], sec=4)
    first_end = min(r["K1"][1], r["K2"][1], r["K3"][1]) if len(r) == 4 else 0
    slots = sorted(q.line(n, "start").get("side_slot", 0) for n in ("K1", "K2", "K3"))
    ok = (len(r) == 4 and rc == [0, 0, 0, 0] and max(r["K1"][0], r["K2"][0], r["K3"][0]) < first_end
          and r["K4"][0] >= first_end and slots == [1, 2, 3] and q.line("K3", "start").get("need_mb") == 5672)
    return ok, (r, rc, slots)


def sl_memory_bounds_slots(td, W):
    """Slots are not enough: with 4000 MB available K2 needs 1024 + 1600 + K1's 1024 + 1000 = 4648, so it
    waits until K1 ended (a sibling's headroom counts, like the holder's)."""
    q, r, rc = sl_slots(td, W, 4000, ["K1", "K2"])
    ok = len(r) == 2 and rc == [0, 0] and r["K2"][0] >= r["K1"][1] and q.serial()
    return ok, (r, rc)


def sl_two_beside(td, W):
    """The same two jobs with 4700 MB available (>= 4648): both run at once, in slots 1 and 2."""
    q, r, rc = sl_slots(td, W, 4700, ["K1", "K2"], sec=4)
    ok = (len(r) == 2 and rc == [0, 0] and r["K2"][0] < r["K1"][1]
          and [q.line(n, "start").get("side_slot") for n in ("K1", "K2")] == [1, 2])
    return ok, (r, rc)


def sl_main_counts_side(td, W):
    """The main lane counts the side job: K (256M) runs 2.5 s beside the holder
    (its fake scope has no memory files: its headroom counts as SIDE_MAX_MB =
    1024). The holder releases; D (2G, --min-mb 0) needs 2048 + 500 + 1024 =
    3572 > 3000, so it starts only after K ended (then 2548 is enough)."""
    q = SL(td, W, avail_mb=3000)
    q.hold()
    k = q.go("K", ["--max-mem", "256M", "--min-mb", "0"], sec=2.5)
    q.until(lambda: q.line("K", "start"))
    d = q.go("D", ["--min-mb", "0"])
    q.wait_line("D")
    q.release_at(0.2)
    finish([k, d])
    r = {n: (s, e) for n, s, e in q.runs()}
    ok = ([k.returncode, d.returncode] == [0, 0] and "K" in r and "D" in r and r["D"][0] >= r["K"][1]
          and q.line("K", "start").get("side_lane") is True
          and q.line("D", "wait", "memory").get("need_mb") == 3572)
    return ok, (q.runs(), q.line("D", "wait", "memory"), [k.returncode, d.returncode])


def side_lane():
    def scenario(fn, *args):
        with tempfile.TemporaryDirectory() as td:
            return fn(td, *args)

    # --- the default path does not touch the side lane (switch on: the cap decides)
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        p = E.run(["--", "true"], HEAVY_JOB_SIDE_LANE="1")
        check("side lane: a default call (2G) creates no side lock and runs as before",
              p.returncode == 0 and not any(os.path.exists(E.lock + s) for s in (".side", ".side2", ".side3"))
              and "side_lane" not in [e for e in E.events() if e["event"] == "start"][-1], p.returncode)
    # --- headroom arithmetic: page cache is not counted as usage
    with tempfile.TemporaryDirectory() as td:
        q = SL(td, WRAPPER, avail_mb=1, cur_mb=700, file_mb=200)
        saved = os.environ.copy()
        os.environ.update(q.env())
        try:
            hr = gate.scope_headroom_mb(q.unit)
        finally:
            os.environ.clear()
            os.environ.update(saved)
        check("side lane: headroom = max - (current - file) = 2048 - 500 = 1548", hr == 1548, hr)

    checks = (
        ("side lane: HEAVY_JOB_SIDE_LANE=0: a 200M call beside the live holder waits for the main lock "
         "as before, no 'side' ticket field, no side lock file", sl_switch_off, ()),
        ("side lane: HEAVY_JOB_SIDE_LANE=yes is not 1: off as well", sl_switch_off, ("yes",)),
        ("side lane: switch 0: the main floor does not read a held side lock", sl_off_main_floor, ()),
        ("side lane: switch unset (on by default): a 1G job runs BESIDE the holder", sl_admit, (None,)),
        ("side lane: a 1G job runs BESIDE the holder (need 1024+1600+1000=3624 <= 5000); "
         "an older default job still waits for the main lock", sl_admit, ()),
        ("side lane: headroom short (3000 < 3624): not beside, runs in its main-lane turn", sl_short, ()),
        ("side lane: holder memory.stat unreadable -> not admitted beside", sl_unreadable, ("stat",)),
        ("side lane: MemAvailable unreadable -> not admitted beside", sl_unreadable, ("meminfo",)),
        ("side lane: FIFO: a younger small job that fits does not pass an older one", sl_fifo, ()),
        ("side lane: three slots: three small jobs run beside the holder at once, the fourth waits for a slot",
         sl_three_beside, ()),
        ("side lane: a sibling's headroom counts: the second job waits when memory is short", sl_memory_bounds_slots, ()),
        ("side lane: two small jobs run at once when memory allows (slots 1 and 2)", sl_two_beside, ()),
        ("side lane: the main lane counts the side job's headroom (D waits for K)", sl_main_counts_side, ()),
    )
    for name, fn, args in checks:
        ok, info = scenario(fn, WRAPPER, *args)
        check(name, ok, info)

    mutants = (
        ("sl-no-headroom", "cap_mb + hr + side_headroom_mb(skip=slot)", "cap_mb + side_headroom_mb(skip=slot)",
         sl_short, ()),
        ("sl-ignores-siblings", " + side_headroom_mb(skip=slot)\n", "\n", sl_memory_bounds_slots, ()),
        ("sl-one-slot", "SIDE_SLOTS = 3 ", "SIDE_SLOTS = 1 ", sl_three_beside, ()),
        ("sl-unreadable-usage-as-0", "    if cur is None or mx is None or file_b is None:\n        return None\n",
         "    if cur is None or mx is None or file_b is None:\n        return 0\n", sl_unreadable, ("stat",)),
        ("sl-unreadable-meminfo", "    if avail is None or need is None or avail < need:\n",
         "    if need is None or (avail is not None and avail < need):\n", sl_unreadable, ("meminfo",)),
        ("sl-no-fifo", '        if side and not scan.get("side_ahead"):\n', "        if side:\n", sl_fifo, ()),
        ("sl-main-ignores-side", 'cap_mb + reserve + side_hr["mb"])', "cap_mb + reserve)",
         sl_main_counts_side, ()),
        ("sl-boundary", "cap_mb <= SIDE_MAX_MB", "cap_mb < SIDE_MAX_MB", sl_admit, ()),
        ("sl-switch-ignored", 'return os.environ.get("HEAVY_JOB_SIDE_LANE", "1") == "1"', "return True",
         sl_switch_off, ()),
        ("sl-default-off", 'os.environ.get("HEAVY_JOB_SIDE_LANE", "1")', 'os.environ.get("HEAVY_JOB_SIDE_LANE")',
         sl_admit, (None,)),
        ("sl-cache-as-usage", "max(0, mx - max(0, cur - file_b))", "max(0, mx - cur)", sl_admit, ()),
    )
    with tempfile.TemporaryDirectory() as mtd:
        for name, old, new, fn, args in mutants:
            W = mutant_wrapper(mtd, name, old, new)
            if W is None:
                check("mutant %s: applies to the gate source" % name, False, "pattern not found")
                continue
            res = scenario(fn, W, *args)
            check("mutant %s: caught by %s" % (name, fn.__name__), not res[0], res)


# Runs the gate at argv[1] with run_child replaced: exit code argv[2], stats {"peak_mb": argv[3]},
# so the finish path sees a chosen peak without a real cgroup (the fake scope has no memory.peak).
HINT_RUNNER = r"""
import importlib.util, sys
spec = importlib.util.spec_from_file_location("g", sys.argv[1])
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)
rc, peak = int(sys.argv[2]), int(sys.argv[3])
g.run_child = lambda argv, env, unit=None, max_sec=None: (rc, {"peak_mb": peak})
sys.exit(g.main(sys.argv[4:]))
"""


def hint_finish(td, W):
    """The finish line of capped runs with a given exit code and peak: the hint
    only for exit 0, in the main lane, and a hint that lowers the run's own memory
    floor max(--min-mb, cap + reserve)."""
    E = Env(td)
    py = os.path.join(os.path.dirname(W), "heavy-job-gate.py")
    seen = []

    def run(rc, peak, cap, *extra, **env):
        p = subprocess.run([sys.executable, "-c", HINT_RUNNER, py, str(rc), str(peak)] + list(extra)
                           + ["--max-mem", cap, "--", "true"],
                           env=E.env(**env), capture_output=True, text=True, timeout=30)
        fin = E.events()[-1]
        seen.append((rc, peak, cap, extra, p.returncode, fin.get("event"), fin.get("max_mem_hint")))
        return p, fin

    def no_hint(p, fin, rc=0):
        return (p.returncode == rc and fin.get("event") == "finish" and "max_mem_hint" not in fin
                and "is enough next time" not in p.stderr)

    # default --min-mb 2500, reserve 500: a 3G cap's floor is 3572, a 1024M one lowers it to 2500
    p, fin = run(0, 400, "3G")
    ok = (p.returncode == 0 and fin.get("event") == "finish" and fin.get("max_mem_hint") == "1024M"
          and "--max-mem 1024M is enough next time" in p.stderr and "floor 3572 -> 2500 MB" in p.stderr
          and "lock" not in p.stderr)
    p, fin = run(1, 400, "3G")  # a failed job: its peak says nothing about what it needs
    ok = no_hint(p, fin, rc=1) and ok
    p, fin = run(0, 1402, "3G")  # the incident: a 3G tsc that peaked at 1402 MB
    ok = ok and fin.get("max_mem_hint") == "2816M" and "floor 3572 -> 3316 MB" in p.stderr
    p, fin = run(0, 1500, "3G")  # twice the peak rounds up to the cap itself: not oversized
    ok = no_hint(p, fin) and ok
    p, fin = run(0, 51, "1536M")  # 1536 + 500 < 2500: the floor is --min-mb either way
    ok = no_hint(p, fin) and ok
    p, fin = run(0, 100, "1G", "--min-mb", "0")  # the run's own --min-mb: floor 1524 -> 756
    ok = ok and fin.get("max_mem_hint") == "256M" and "floor 1524 -> 756 MB" in p.stderr
    p, fin = run(0, 64, "256M", "--min-mb", "0")  # 64 * 4 == 256, but the hint is the cap itself
    ok = no_hint(p, fin) and ok
    p, fin = run(0, 400, "3G", "--allow-uncapped", HEAVY_JOB_NO_SCOPE="1")  # no cap, no cap hint
    ok = no_hint(p, fin) and ok
    side = hint_side_lane(os.path.join(td, "side"), py)
    seen.append(("side", side))
    return ok and side[0], seen


def hint_side_lane(td, py):
    """A 1G job (peak 100 MB, --min-mb 0) admitted to the side lane gets no hint: its
    real floor adds the main job's headroom and the side reserve, so the main-lane
    floor numbers would be wrong. The same call in the main lane does get 256M."""
    d = os.path.join(td, "gate")
    os.makedirs(d)
    with open(py) as f:
        src = f.read()
    main_guard = 'if __name__ == "__main__":'
    if src.count(main_guard) != 1:
        return False, "main guard not found"
    stub = 'run_child = lambda argv, env, unit=None, max_sec=None: (0, {"peak_mb": 100})\n'
    with open(os.path.join(d, "heavy-job-gate.py"), "w") as f:
        f.write(src.replace(main_guard, stub + main_guard))
    shutil.copy(WRAPPER, os.path.join(d, "heavy-job-gate.sh"))
    W = os.path.join(d, "heavy-job-gate.sh")
    q = SL(td, W, avail_mb=5000, cur_mb=648, file_mb=200)
    q.hold()
    k = q.go("K", SMALL)
    q.until(lambda: q.line("K", "finish"))
    q.release()
    finish([k])
    side_st, side_fin = q.line("K", "start"), q.line("K", "finish")
    m = q.go("M", SMALL)  # the lock is free now: the main lane
    finish([m])
    main_fin = q.line("M", "finish")
    ok = (side_st.get("side_lane") is True and "max_mem_hint" not in side_fin
          and "side_lane" not in q.line("M", "start") and main_fin.get("max_mem_hint") == "256M")
    return ok, (side_st, side_fin, main_fin)


def side_lane_nested():
    """A nested call whose outer job holds a SIDE slot (.side2) while the main lane is held by
    someone else: verified by token + scope; a wrong token, or the side lane off, is not."""
    unit, tok = "heavy-job-1-1", "cafe1234"
    with tempfile.TemporaryDirectory() as td:
        E = Env(td)
        marker = os.path.join(td, "ran")
        fds = []
        for path, token in ((E.lock, "main0000"), (E.lock + ".side2", tok)):
            fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.write(fd, ("token=%s pid=1 unit=%s since=x label=outer\n" % (token, unit)).encode())
            fds.append(fd)

        def call(token, side):
            saved, saved_cg = dict(os.environ), gate.self_cgroup_parts
            e = E.env(HEAVY_JOB_ACTIVE="1", HEAVY_JOB_TOKEN=token, HEAVY_JOB_SIDE_LANE=side)
            os.environ.clear()
            os.environ.update(e)
            gate.self_cgroup_parts = lambda: ["user.slice", unit + ".scope"]
            try:
                rc = gate.main(["--wait-sec", "1", "--", "touch", marker])
            finally:
                gate.self_cgroup_parts = saved_cg
                os.environ.clear()
                os.environ.update(saved)
            ev = [e for e in E.events() if e["event"].startswith("nested")]
            return rc, ev[-1] if ev else None, os.path.exists(marker)
        rc, ev, ran = call(tok, "1")
        check("side lane nested: matching token + scope in the .side2 lock -> verified, command runs",
              rc == 0 and ran and ev and ev["event"] == "nested", (rc, ev, ran))
        if ran:
            os.unlink(marker)
        rc, ev, ran = call("deadbeef", "1")
        check("side lane nested: a token no lock carries -> refused 73, nested_unverified, command not run",
              rc == 73 and not ran and ev and ev["event"] == "nested_unverified", (rc, ev, ran))
        rc, ev, ran = call(tok, "0")
        check("side lane nested: the side lane off -> the .side2 lock is not read, refused 73",
              rc == 73 and not ran and ev and ev["event"] == "nested_unverified", (rc, ev, ran))
        for fd in fds:
            os.close(fd)
    # liveGatedJobs() in the dashboard lists the slot locks by hand: it must name the same ones
    ts = open(os.path.join(os.path.dirname(__file__), "..", "..", "src", "web", "heavy-job-owner.ts")).read()
    ts_slots = re.findall(r"\$\{paths\.lock\}(\.side\d*)", ts)
    gate_slots = [p[len(gate.lock_path()):] for p in gate.side_lock_paths()]
    check("side lane: the dashboard's slot-lock list matches the gate's side_lock_paths()",
          ts_slots == gate_slots, (ts_slots, gate_slots))


def cap_hint():
    f = gate.cap_hint_mb
    # (peak, cap, min_mb, reserve, expected)
    cases = [(400, 3072, 2500, 500, 1024), (300, 4096, 2500, 500, 768), (1000, 4096, 2500, 500, 2048),
             (51, 2048, 2500, 500, None),  # floor 2548 -> 2500: 48 MB, under one 256M step
             (51, 2000, 2500, 500, None), (51, 1536, 2500, 500, None),  # floor is min_mb either way
             (1402, 3072, 2500, 500, 2816),  # the incident: floor 3572 -> 3316
             (512, 2048, 0, 500, 1024), (513, 2048, 0, 500, 1280),  # no quarter rule
             (900, 2048, 0, 500, None), (1100, 2048, 0, 500, None),  # hint == cap / above the cap
             (64, 256, 0, 500, None),  # the hint (256M) is not below the cap
             (129, 1024, 0, 500, 512), (100, 512, 0, 500, 256),  # rounded up, at least 256
             (0, 2048, 0, 500, None), (-5, 2048, 0, 500, None), (None, 2048, 0, 500, None),
             (True, 2048, 0, 500, None)]
    got = [(c[:4], f(*c[:4])) for c in cases]
    check("cap_hint_mb: twice the peak rounded up to 256M (at least 256M), only when the hint lowers "
          "max(min_mb, cap + reserve) by >= 256M; None for an unknown, zero, negative or bool peak",
          all(f(*c[:4]) == c[4] for c in cases), got)
    with tempfile.TemporaryDirectory() as td:
        ok, info = hint_finish(td, WRAPPER)
    check("cap hint: finish line max_mem_hint and the floor note only for a capped exit-0 main-lane run "
          "whose hint lowers the floor", ok, info)
    mutants = (
        ("hint-no-floor-rule", "max(min_mb, cap_mb + reserve) - max(min_mb, hint + reserve) >= 256", "hint < cap_mb"),
        ("hint-any-exit", "if scoped and code == 0 and not side:", "if scoped and not side:"),
        ("hint-side-lane", "if scoped and code == 0 and not side:", "if scoped and code == 0:"),
    )
    with tempfile.TemporaryDirectory() as mtd:
        for name, old, new in mutants:
            W = mutant_wrapper(mtd, name, old, new)
            if W is None:
                check("mutant %s: applies to the gate source" % name, False, "pattern not found")
                continue
            with tempfile.TemporaryDirectory() as td:
                ok, info = hint_finish(td, W)
            check("mutant %s: caught by hint_finish" % name, not ok, info)

if __name__ == "__main__":
    sys.exit(main())
