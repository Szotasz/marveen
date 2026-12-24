#!/usr/bin/env python3
"""Language choice for inbound voice notes (_stt_languages, _pick_language).

Pins:
- the language list comes from the argument, then MARVEEN_WHISPER_LANGS, then
  'hu'; junk codes are dropped and an empty result falls back to 'hu';
- one allowed language is used as-is, with NO detection call;
- several allowed languages pick the most probable of the ALLOWED codes only,
  even when Whisper's free top guess is another language (measured live
  2026-11-19: a 3 s Hungarian clip came back 62% Swedish, a Slovak one is
  routinely close to Czech);
- a detection error falls back to the first (preferred) code.

No venv, no audio: faster_whisper is stubbed. Run: python3 <thisfile>
Exit 0 = all pass.
"""
import importlib.util
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(os.path.dirname(HERE), "voice", "_vtools.py")

# Stub faster_whisper.audio.decode_audio so _pick_language runs without the venv.
fw = types.ModuleType("faster_whisper")
fw_audio = types.ModuleType("faster_whisper.audio")
fw_audio.decode_audio = lambda path: "AUDIO:" + path
fw.audio = fw_audio
sys.modules["faster_whisper"] = fw
sys.modules["faster_whisper.audio"] = fw_audio

spec = importlib.util.spec_from_file_location("_vtools", SRC)
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)
# No ffmpeg run in a unit test: _decode_audio hands the path back, as it does
# when ffmpeg is missing, so the stubbed faster_whisper decoder takes over.
v._decode_audio = lambda path: path

failures = []


def check(name, got, want):
    if got != want:
        failures.append("%s: got %r, want %r" % (name, got, want))


class FakeModel:
    def __init__(self, probs=None, boom=False):
        self.probs = probs or []
        self.boom = boom
        self.calls = 0

    def detect_language(self, audio, **kw):
        self.calls += 1
        if self.boom:
            raise RuntimeError("detector exploded")
        return (self.probs[0][0] if self.probs else "en", 1.0, self.probs)


os.environ.pop("MARVEEN_WHISPER_LANGS", None)
check("default", v._stt_languages(), ["hu"])
check("arg list", v._stt_languages("hu,sk"), ["hu", "sk"])
check("normalised", v._stt_languages(" HU , sk ,sk"), ["hu", "sk"])
check("junk dropped", v._stt_languages("hu,xx1,../,sk"), ["hu", "sk"])
check("all junk -> hu", v._stt_languages(",,1"), ["hu"])
os.environ["MARVEEN_WHISPER_LANGS"] = "sk,hu"
check("env used", v._stt_languages(), ["sk", "hu"])
check("arg beats env", v._stt_languages("en"), ["en"])
os.environ.pop("MARVEEN_WHISPER_LANGS", None)

m = FakeModel([("sv", 0.62), ("hu", 0.004), ("sk", 0.0)])
check("single: no detection", v._pick_language(m, "x.ogg", ["hu"]), "hu")
check("single: detector not called", m.calls, 0)

m = FakeModel([("sv", 0.62), ("nn", 0.12), ("hu", 0.004), ("sk", 0.0)])
check("free top guess ignored", v._pick_language(m, "x.ogg", ["hu", "sk"]), "hu")

m = FakeModel([("sk", 0.995), ("cs", 0.002), ("hu", 0.0)])
check("slovak picked", v._pick_language(m, "x.ogg", ["hu", "sk"]), "sk")

m = FakeModel([("cs", 0.9), ("pl", 0.1)])
check("no allowed score -> first", v._pick_language(m, "x.ogg", ["sk", "hu"]), "sk")

m = FakeModel(boom=True)
check("error -> first", v._pick_language(m, "x.ogg", ["hu", "sk"]), "hu")

if failures:
    print("FAIL")
    for f in failures:
        print("  " + f)
    sys.exit(1)
print("OK voice-stt-languages")
