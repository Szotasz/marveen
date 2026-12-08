"""Model-free tests for voice-daemon.py (DISCORDVOICE1204): no Discord, no whisper or Piper load.
Needs the voice venv (numpy, PyAV): <voice dir>/venv/bin/python -m unittest scripts/voice/test_voice_daemon.py"""
import importlib.util
import io
import os
import unittest

import av
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("voice_daemon", os.path.join(HERE, "voice-daemon.py"))
vd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vd)


def opus_frames(seconds=1.0, garbage_every=0):
    """Length-prefixed Opus packets of a 440 Hz tone, 20 ms each, as Discord sends them; optionally a random
    packet after every Nth one."""
    enc = av.CodecContext.create("libopus", "w")
    enc.sample_rate, enc.layout, enc.format, enc.bit_rate = 48000, "stereo", "s16", 64000
    rng = np.random.default_rng(7)
    out, n = [], int(seconds * 50)
    t = np.arange(960) / 48000
    for i in range(n):
        tone = (8000 * np.sin(2 * np.pi * 440 * (t + i * 0.02))).astype(np.int16)
        fr = av.AudioFrame.from_ndarray(np.repeat(tone, 2).reshape(1, -1), format="s16", layout="stereo")
        fr.sample_rate, fr.pts = 48000, i * 960
        for p in enc.encode(fr):
            out.append(bytes(p))
        if garbage_every and i % garbage_every == 3:
            out.append(rng.integers(0, 256, 60 + i % 40, dtype=np.uint8).tobytes())
    return b"".join(len(p).to_bytes(2, "big") + p for p in out), len(out)


class FakeEngine:
    cfg = {"stt_model": "fake", "voice": "fake"}

    def transcribe(self, pcm, deadline=None):
        self.last = pcm
        return None if deadline is not None and deadline < 0 else "szia"


class OpusDecode(unittest.TestCase):
    def test_clean_packets_decode_to_16k_mono(self):
        data, n = opus_frames(1.0)
        pcm, packets, bad = vd.decode_opus_frames(data)
        self.assertEqual((packets, bad), (n, 0))
        self.assertAlmostEqual(len(pcm) / 32, 1000, delta=60)

    def test_garbage_packets_are_skipped_not_fatal(self):
        data, n = opus_frames(2.0, garbage_every=10)
        pcm, packets, bad = vd.decode_opus_frames(data)
        self.assertEqual(packets, n)
        self.assertGreater(len(pcm), 16000 * 2)
        # the decoder survived: a clean set right after still decodes in full
        self.assertEqual(vd.decode_opus_frames(opus_frames(0.5)[0])[2], 0)

    def test_truncated_frame_stops_cleanly(self):
        self.assertEqual(vd.decode_opus_frames(b"\x00\x09abc"), (b"", 0, 1))


class Protocol(unittest.TestCase):
    def test_stt_opus_through_handle(self):
        data, n = opus_frames(1.0)
        r, body = vd.handle(FakeEngine(), {"op": "stt_opus"}, data)
        self.assertEqual((r["ok"], r["text"], r["packets"], r["bad_packets"], body), (True, "szia", n, 0, b""))

    def test_expired_deadline_reported(self):
        r, _ = vd.handle(FakeEngine(), {"op": "stt_opus", "deadline": -1}, opus_frames(0.5)[0])
        self.assertEqual((r["ok"], r["text"], r.get("expired")), (True, "", True))

    def test_bad_header_len_rejected(self):
        with self.assertRaises(ValueError):
            vd.read_request(io.BytesIO(b'{"op":"stt","len":-1}\n'))
        with self.assertRaises(ValueError):
            vd.read_request(io.BytesIO(b'{"op":"stt","len":10}\nabc'))

    def test_unknown_op_and_empty_tts(self):
        self.assertFalse(vd.handle(FakeEngine(), {"op": "x"}, b"")[0]["ok"])
        self.assertFalse(vd.handle(FakeEngine(), {"op": "tts", "text": " "}, b"")[0]["ok"])

    def test_hallucination_filter(self):
        self.assertTrue(vd.is_hallucination(" Köszönöm, hogy megnézted! "))
        self.assertTrue(vd.is_hallucination("A  A  A  A  A  A  A  A  A  A  A  A  A  A"))
        self.assertFalse(vd.is_hallucination("Mikrofon próba 1-2-3."))
        self.assertFalse(vd.is_hallucination("Ló, ló, ló!"))

    def test_voice_name_must_be_a_plain_model_name(self):
        os.environ["DISCORD_VOICE_TTS_VOICE"] = "../../etc/x"
        try:
            with self.assertRaises(SystemExit):
                vd._cfg()
        finally:
            del os.environ["DISCORD_VOICE_TTS_VOICE"]


if __name__ == "__main__":
    unittest.main()
