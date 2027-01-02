#!/usr/bin/env python3
"""The optional local transcriber (`stt-engine`) in front of Whisper.

Pins, each through transcribe(), the entry the callers use:
- no engine file, or one that is not executable: Whisper, as before, and silent;
- a working engine: its text on one line, Whisper is not run;
- a non-zero exit, no text, text that is not UTF-8, a file that cannot be started,
  a timeout: Whisper runs once and stdout holds its text only;
- a timeout also ends the programs the engine started;
- stderr names the reason and never the engine's output;
- it is called for Hungarian alone: not for "hu,sk", not for "sk";
- it gets the file's absolute path, and of the environment only PATH and HOME;
- word timings (transcribe-words) stay on Whisper.

Real small engine scripts, a stubbed Whisper, no venv, no network.
Run: python3 <thisfile>. Exit 0 = all pass.
"""
import contextlib
import importlib.util
import io
import os
import shutil
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(os.path.dirname(HERE), "voice", "_vtools.py")

spec = importlib.util.spec_from_file_location("_vtools", SRC)
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)

failures = []


def check(name, got, want):
    if got != want:
        failures.append("%s: got %r, want %r" % (name, got, want))


check("the engine's place", v._STT_ENGINE, os.path.expanduser("~/.local/share/marveen-voice/stt-engine"))
# 160 s is the dashboard's whole budget for one voice note; Whisper needs the rest of it.
check("the wait leaves Whisper most of the budget", 30 < v._STT_ENGINE_TIMEOUT_S <= 40, True)

tmp = os.path.realpath(tempfile.mkdtemp(prefix="stt-engine-test-"))
audio = os.path.join(tmp, "a.ogg")
with open(audio, "w") as f:
    f.write("x")
v._STT_ENGINE = os.path.join(tmp, "stt-engine")
os.environ.pop("MARVEEN_WHISPER_LANGS", None)

whisper_calls = []


def fake_whisper(path, words=False, langs=None):
    whisper_calls.append((path, words, langs))
    print("WHISPER")


v._whisper = fake_whisper


def engine(body, mode=0o700):
    if os.path.exists(v._STT_ENGINE):
        os.unlink(v._STT_ENGINE)
    if body is not None:
        with open(v._STT_ENGINE, "w") as f:
            f.write(body)
        os.chmod(v._STT_ENGINE, mode)


def run(langs=None, path=audio):
    """(stdout, stderr, number of Whisper runs) of one transcribe() call. stderr is taken at the
    file descriptor, so what the engine itself writes there would show too."""
    del whisper_calls[:]
    out = io.StringIO()
    with tempfile.TemporaryFile("w+") as err:
        saved = os.dup(2)
        os.dup2(err.fileno(), 2)
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                v.transcribe(path, "/nonexistent-state-dir", langs)
        finally:
            os.dup2(saved, 2)
            os.close(saved)
        err.seek(0)
        return out.getvalue(), err.read(), len(whisper_calls)


def failed(reason):
    return ("WHISPER\n", "stt-engine failed (%s), using Whisper\n" % reason, 1)


try:
    engine(None)
    check("no engine", run(), ("WHISPER\n", "", 1))
    check("no engine: Whisper gets the same arguments", whisper_calls, [(audio, False, ["hu"])])
    engine("#!/bin/sh\necho HELLO\n", mode=0o600)
    check("not executable", run(), ("WHISPER\n", "", 1))

    engine("#!/bin/sh\nprintf 'szia \\n  vil\\303\\241g\\n'\necho NOISE >&2\n")
    check("works", run(), ("szia világ\n", "", 0))
    check("explicit hu", run("hu"), ("szia világ\n", "", 0))
    check("hu,sk is Whisper's", run("hu,sk"), ("WHISPER\n", "", 1))
    check("sk is Whisper's", run("sk"), ("WHISPER\n", "", 1))

    engine("#!/bin/sh\necho SECRET-TEXT\necho SECRET-TEXT >&2\nexit 3\n")
    check("non-zero exit", run(), failed("exit 3"))
    engine("#!/bin/sh\nprintf ' \\n'\n")
    check("no text", run(), failed("no text"))
    engine("#!/bin/sh\nprintf 'SECRET-TEXT \\377'\n")
    check("not UTF-8", run(), failed("UnicodeDecodeError"))
    engine("#!/nonexistent/interpreter\n")
    check("cannot be started", run(), failed("FileNotFoundError"))

    # The engine waits for a program of its own, as a wrapper does: both must be gone.
    started, survived = os.path.join(tmp, "started"), os.path.join(tmp, "survived")
    engine("#!/bin/sh\necho SECRET-TEXT\n(echo > '%s'; sleep 3; echo > '%s') &\nwait\nsleep 20\n" % (started, survived))
    limit, v._STT_ENGINE_TIMEOUT_S = v._STT_ENGINE_TIMEOUT_S, 1
    began = time.monotonic()
    check("timeout", run(), failed("TimeoutExpired"))
    check("timeout: does not wait for the engine", time.monotonic() - began < 15, True)
    v._STT_ENGINE_TIMEOUT_S = limit
    time.sleep(4)
    check("timeout: the engine's own child ran, and was ended", (os.path.exists(started), os.path.exists(survived)), (True, False))

    # A Telegram file_id takes the same way after the download; the temporary file is removed.
    engine("#!/bin/sh\necho \"GOT $(cat \"$1\")\"\n")
    fetched = []

    def fake_urlretrieve(_url, dest):
        fetched.append(dest)
        with open(dest, "w") as f:
            f.write("DOWNLOADED")

    real = v._token, v.urllib.request.urlopen, v.urllib.request.urlretrieve
    v._token = lambda _state_dir: "T"
    v.urllib.request.urlopen = lambda *_a, **_k: io.StringIO('{"result": {"file_path": "voice/f"}}')
    v.urllib.request.urlretrieve = fake_urlretrieve
    try:
        check("file_id", run(path="FILEID"), ("GOT DOWNLOADED\n", "", 0))
    finally:
        v._token, v.urllib.request.urlopen, v.urllib.request.urlretrieve = real
    check("file_id: the download is removed", [os.path.exists(p) for p in fetched], [False])

    # What the engine is given: one absolute path, and nothing else of the caller's environment.
    os.environ["TELEGRAM_BOT_TOKEN"] = "not-for-the-engine"
    engine("#!/bin/sh\n/usr/bin/env | /usr/bin/cut -d= -f1 | /usr/bin/sort\necho \"ARGS=$#:$1\"\n")
    cwd = os.getcwd()
    os.chdir(tmp)
    try:
        words = run(path="a.ogg")[0].split()
    finally:
        os.chdir(cwd)
        del os.environ["TELEGRAM_BOT_TOKEN"]
    # PWD, SHLVL, OLDPWD and _ are the shell's own.
    check("the environment", sorted(set(words[:-1]) - {"PWD", "SHLVL", "OLDPWD", "_"}), ["HOME", "PATH"])
    check("the argument", words[-1], "ARGS=1:" + audio)
finally:
    shutil.rmtree(tmp, ignore_errors=True)

with open(SRC, encoding="utf-8") as f:
    check("word timings stay on Whisper", f.read().count("_whisper(sys.argv[2], words=True)"), 1)

if failures:
    print("FAIL")
    for line in failures:
        print("  " + line)
    sys.exit(1)
print("OK voice-stt-engine")
