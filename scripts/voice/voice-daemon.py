#!/usr/bin/env python3
"""Long-running STT/TTS helper for the Discord voice module.

Loads faster-whisper and a Piper voice once, then serves requests on a unix
socket. Audio never touches the disk.

Framing (both directions): one JSON header line terminated by "\\n", followed by
exactly header["len"] raw bytes when "len" is present.

  -> {"op":"ping"}
  <- {"ok":true,"stt_model":"medium","voice":"hu_HU-anna-medium","rss_kb":N}

  -> {"op":"stt","len":N}  + N bytes s16le mono 16 kHz
  <- {"ok":true,"text":"...","ms":N,"audio_ms":N}

  -> {"op":"stt_opus","len":N}  + N bytes: Opus packets (48 kHz stereo, as Discord sends
     them), each prefixed with its length as a 2-byte big-endian integer. Packets that do
     not decode are skipped and counted, never fatal.
  <- {"ok":true,"text":"...","ms":N,"audio_ms":N,"packets":N,"bad_packets":N}
     Optional "deadline" (epoch ms): if it has passed by the time the model is free,
     the request is skipped and the reply carries "expired":true.

  -> {"op":"tts","text":"..."}
  <- {"ok":true,"rate":22050,"len":N,"ms":N} + N bytes s16le mono

Errors: {"ok":false,"error":"..."} and the connection stays usable.

Usage: venv/bin/python voice-daemon.py <socket-path>
Env:   MARVEEN_VOICE_DIR        install dir of install-voice.sh (default ~/.local/share/marveen-voice)
       DISCORD_VOICE_TTS_VOICE  Piper voice name under <dir>/voices (default hu_HU-anna-medium)
       DISCORD_VOICE_STT_MODEL  faster-whisper model (default medium)
       DISCORD_VOICE_STT_LANG   language code (default hu)
       DISCORD_VOICE_STT_BEAM   beam size (default 1)
"""
import io
import json
import os
import re
import resource
import socket
import socketserver
import sys
import threading
import time
import wave

import numpy as np

MAX_STT_BYTES = 16000 * 2 * 60  # one minute of 16 kHz s16le mono; Opus input is far smaller
MAX_TTS_CHARS = 4000
VOICE_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")

# Whisper invents these on silence or noise; dropped when they are the whole transcript.
HALLUCINATIONS = {
    "köszönöm, hogy megnézted",
    "köszönöm a figyelmet",
    "feliratozta",
    "feliratok",
    "subtitles by the amara.org community",
    "thank you for watching",
    "köszönöm",
}


def _cfg():
    voice_dir = os.environ.get("MARVEEN_VOICE_DIR") or os.path.expanduser("~/.local/share/marveen-voice")
    voice = os.environ.get("DISCORD_VOICE_TTS_VOICE") or "hu_HU-anna-medium"
    if not VOICE_NAME_RE.match(voice):
        sys.exit(f"invalid DISCORD_VOICE_TTS_VOICE: {voice!r}")
    return {
        "voice_path": os.path.join(voice_dir, "voices", voice + ".onnx"),
        "voice": voice,
        "stt_model": os.environ.get("DISCORD_VOICE_STT_MODEL") or "medium",
        "lang": os.environ.get("DISCORD_VOICE_STT_LANG") or "hu",
        "beam": int(os.environ.get("DISCORD_VOICE_STT_BEAM") or "1"),
    }


def decode_opus_frames(payload):
    """Length-prefixed Opus packets -> (16 kHz mono s16le bytes, packets, bad packets)."""
    import av
    dec = av.CodecContext.create("opus", "r")
    dec.sample_rate = 48000
    dec.layout = "stereo"
    rs = av.AudioResampler(format="s16", layout="mono", rate=16000)
    out, n, bad, i = [], 0, 0, 0
    while i + 2 <= len(payload):
        ln = int.from_bytes(payload[i:i + 2], "big")
        pkt = payload[i + 2:i + 2 + ln]
        i += 2 + ln
        if len(pkt) != ln or ln == 0:
            bad += 1
            break
        n += 1
        try:
            frames = dec.decode(av.Packet(pkt))
        except Exception:
            bad += 1
            continue
        for fr in frames:
            for r in rs.resample(fr):
                out.append(bytes(r.planes[0])[: r.samples * 2])
    for r in rs.resample(None):
        out.append(bytes(r.planes[0])[: r.samples * 2])
    return b"".join(out), n, bad


def keep_segment(seg):
    if seg.compression_ratio > 2.4:
        return False
    return not (seg.no_speech_prob > 0.6 and seg.avg_logprob < -1.0)


def is_hallucination(text):
    t = text.strip().strip(".!?…").strip().lower()
    if not t or t in HALLUCINATIONS:
        return True
    words = re.findall(r"\w+", t)
    # "A A A A A A" and the like: many words, almost no distinct ones.
    return len(words) >= 6 and len(set(words)) / len(words) < 0.3


class Engine:
    def __init__(self, cfg, load=True):
        self.cfg = cfg
        self.lock = threading.Lock()
        self.stt = self.tts = None
        if load:
            from faster_whisper import WhisperModel
            from piper import PiperVoice
            self.stt = WhisperModel(cfg["stt_model"], device="cpu", compute_type="int8",
                                    cpu_threads=os.cpu_count() or 4)
            self.tts = PiperVoice.load(cfg["voice_path"])

    def transcribe(self, pcm, deadline=None):
        """Returns the transcript, or None if the deadline passed while waiting for the model."""
        audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        with self.lock:
            if deadline is not None and time.time() * 1000 > deadline:
                return None
            # Measured 2026-12-04 (live, 3 speakers): on noise whisper looped "A A A ..." and took
            # 32 s for 11 s of audio, and the temperature fallback retried it. VAD drops the noise,
            # a single temperature disables the retries, max_new_tokens caps a runaway loop.
            segs, _ = self.stt.transcribe(
                audio, language=self.cfg["lang"], beam_size=self.cfg["beam"],
                vad_filter=True, vad_parameters={"min_silence_duration_ms": 500},
                condition_on_previous_text=False, temperature=0.0, max_new_tokens=160,
                compression_ratio_threshold=2.4, no_speech_threshold=0.6)
            kept = [s.text for s in segs if keep_segment(s)]
        text = " ".join(kept).strip()
        return "" if is_hallucination(text) else text

    def synthesize(self, text):
        buf = io.BytesIO()
        with self.lock:
            with wave.open(buf, "wb") as w:
                self.tts.synthesize_wav(text, w)
        buf.seek(0)
        with wave.open(buf) as r:
            return r.getframerate(), r.readframes(r.getnframes())


def handle(engine, header, payload):
    op = header.get("op")
    if op == "ping":
        return {"ok": True, "stt_model": engine.cfg["stt_model"], "voice": engine.cfg["voice"],
                "rss_kb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}, b""
    if op == "stt":
        if len(payload) % 2:
            return {"ok": False, "error": "odd pcm length"}, b""
        t = time.monotonic()
        text = engine.transcribe(payload)
        return {"ok": True, "text": text, "ms": round((time.monotonic() - t) * 1000),
                "audio_ms": round(len(payload) / 32)}, b""
    if op == "stt_opus":
        t = time.monotonic()
        deadline = header.get("deadline")
        deadline = deadline if isinstance(deadline, (int, float)) else None
        pcm, n, bad = decode_opus_frames(payload)
        text = engine.transcribe(pcm, deadline) if pcm else ""
        resp = {"ok": True, "text": text or "", "ms": round((time.monotonic() - t) * 1000),
                "audio_ms": round(len(pcm) / 32), "packets": n, "bad_packets": bad}
        if text is None:
            resp["expired"] = True
        return resp, b""
    if op == "tts":
        text = header.get("text")
        if not isinstance(text, str) or not text.strip():
            return {"ok": False, "error": "empty text"}, b""
        if len(text) > MAX_TTS_CHARS:
            return {"ok": False, "error": "text too long"}, b""
        t = time.monotonic()
        rate, pcm = engine.synthesize(text)
        return {"ok": True, "rate": rate, "len": len(pcm), "ms": round((time.monotonic() - t) * 1000)}, pcm
    return {"ok": False, "error": f"unknown op {op!r}"}, b""


def read_request(rfile):
    line = rfile.readline(8192)
    if not line:
        return None
    if not line.endswith(b"\n"):
        raise ValueError("header too long or truncated")
    header = json.loads(line)
    if not isinstance(header, dict):
        raise ValueError("header is not an object")
    n = header.get("len", 0)
    if not isinstance(n, int) or n < 0 or n > MAX_STT_BYTES:
        raise ValueError("bad len")
    payload = rfile.read(n) if n else b""
    if len(payload) != n:
        raise ValueError("truncated payload")
    return header, payload


def make_handler(engine):
    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            while True:
                try:
                    req = read_request(self.rfile)
                except (ValueError, json.JSONDecodeError) as e:
                    self._send({"ok": False, "error": str(e)}, b"")
                    return  # framing is lost, drop the connection
                if req is None:
                    return
                try:
                    resp, body = handle(engine, *req)
                except Exception as e:  # a model failure must not kill the daemon
                    resp, body = {"ok": False, "error": f"{type(e).__name__}: {e}"}, b""
                self._send(resp, body)

        def _send(self, resp, body):
            self.wfile.write(json.dumps(resp, ensure_ascii=False).encode() + b"\n" + body)
            self.wfile.flush()

    return Handler


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: voice-daemon.py <socket-path>")
    path = sys.argv[1]
    cfg = _cfg()
    t = time.monotonic()
    engine = Engine(cfg)
    load_ms = round((time.monotonic() - t) * 1000)
    if os.path.exists(path):
        os.unlink(path)
    old = os.umask(0o177)
    try:
        server = Server(path, make_handler(engine))
    finally:
        os.umask(old)
    os.chmod(path, 0o600)
    print(json.dumps({"ready": True, "load_ms": load_ms, "stt_model": cfg["stt_model"], "voice": cfg["voice"]}),
          flush=True)
    try:
        server.serve_forever()
    finally:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


if __name__ == "__main__":
    main()
