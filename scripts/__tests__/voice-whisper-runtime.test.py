#!/usr/bin/env python3
"""Whisper device and compute type from the environment (#3462). No audio, no model, no network:
faster_whisper is replaced by a stub that records how WhisperModel is built, and both call
sites (transcribe and canary) are driven through it."""
import contextlib
import io
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "voice"))
import _vtools as v  # noqa: E402

fails = 0


def check(name, got, want):
    global fails
    ok = got == want
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" -- got {got!r}, want {want!r}"))
    if not ok:
        fails += 1


NAMES = ("MARVEEN_WHISPER_DEVICE", "MARVEEN_WHISPER_COMPUTE_TYPE", "MARVEEN_WHISPER_MODEL")


def env(**values):
    for n in NAMES:
        os.environ.pop(n, None)
    for k, val in values.items():
        os.environ[k] = val


def runtime(**values):
    env(**values)
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        got = v._whisper_runtime()
    return got, err.getvalue()


# The defaults are the values that were hard-coded before.
check("no setting: cpu, int8", runtime()[0], ("cpu", "int8"))
check("empty setting: cpu, int8", runtime(MARVEEN_WHISPER_DEVICE="", MARVEEN_WHISPER_COMPUTE_TYPE=" ")[0], ("cpu", "int8"))
check("no setting: nothing on stderr", runtime()[1], "")

# Documented names pass, case and blanks aside.
check("cuda, int8_float16", runtime(MARVEEN_WHISPER_DEVICE="cuda", MARVEEN_WHISPER_COMPUTE_TYPE="int8_float16")[0], ("cuda", "int8_float16"))
check("auto, auto", runtime(MARVEEN_WHISPER_DEVICE="auto", MARVEEN_WHISPER_COMPUTE_TYPE="auto")[0], ("auto", "auto"))
check("case and blanks", runtime(MARVEEN_WHISPER_DEVICE=" CUDA ", MARVEEN_WHISPER_COMPUTE_TYPE="Float16")[0], ("cuda", "float16"))
for ct in v._WHISPER_COMPUTE_TYPES:
    check(f"compute type {ct}", runtime(MARVEEN_WHISPER_COMPUTE_TYPE=ct)[0], ("cpu", ct))

# Anything else: the default, and one stderr line that names the setting but not the value.
got, err = runtime(MARVEEN_WHISPER_DEVICE="cuda:0; X=1", MARVEEN_WHISPER_COMPUTE_TYPE="fp16")
check("unknown values fall back", got, ("cpu", "int8"))
check("stderr names both settings", ("MARVEEN_WHISPER_DEVICE" in err, "MARVEEN_WHISPER_COMPUTE_TYPE" in err), (True, True))
check("stderr does not echo the value", ("cuda:0" in err, "fp16" in err), (False, False))
check("mps is not a documented faster-whisper device", runtime(MARVEEN_WHISPER_DEVICE="mps")[0], ("cpu", "int8"))

# Both call sites build the model with the settings.
built = []


class FakeModel:
    def __init__(self, name, **kwargs):
        built.append((name, kwargs))

    def transcribe(self, audio, **kwargs):
        return [], None


sys.modules["faster_whisper"] = types.SimpleNamespace(WhisperModel=FakeModel)
v._decode_audio = lambda path: None


def build_through(call, **values):
    env(**values)
    built.clear()
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            call()
        except SystemExit:  # the canary exits with its verdict
            pass
    return built[-1] if built else None


real_run = v.subprocess.run
v.subprocess.run = lambda *a, **k: None  # the canary's piper call
try:
    for label, call in (("transcribe", lambda: v._whisper("/nonexistent.ogg")),
                        ("canary", lambda: v.canary("/nonexistent.onnx", "szia"))):
        check(f"{label}: no setting is cpu/int8 (as before)", build_through(call),
              ("small", {"device": "cpu", "compute_type": "int8"}))
        check(f"{label}: settings reach WhisperModel", build_through(
            call, MARVEEN_WHISPER_DEVICE="cuda", MARVEEN_WHISPER_COMPUTE_TYPE="int8_float16", MARVEEN_WHISPER_MODEL="medium"),
            ("medium", {"device": "cuda", "compute_type": "int8_float16"}))
finally:
    v.subprocess.run = real_run

print("All tests passed." if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
