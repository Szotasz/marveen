# Voice messaging (per-agent voice)

> Agents receive and send voice messages — everything runs locally, no external API, no recurring cost.

---

## 🎯 What it does / why it matters

When you send a voice note to an agent on Telegram, you can get one back. Not a text reply to a voice message — actual back-and-forth voice communication.

Three things make this interesting:

1. **Fully local.** Both speech recognition (STT) and speech synthesis (TTS) run on your own machine — no external API calls, no privacy concerns, no usage fees.
2. **Per-agent configuration.** Not a fleet-wide toggle: each agent has its own mode and voice model. One agent can stay text-only while another always replies with audio.
3. **Transparent pipeline.** The transcript is injected into the agent's context as readable text — no black box, fully loggable, easy to debug.

---

## 🛠 How it works

### The pipeline

```
Inbound voice note (Telegram)
  │
  ▼
Server-side STT (faster-whisper)
  ├─ transcribes audio to text
  └─ injects transcript into the agent prompt
        │
        ▼
Agent produces a text reply
  │
  ▼
TTS (Piper) → OGG/Opus encoding → native sendVoice
```

No extra steps on the agent side: the text reply is automatically synthesised and sent as a native Telegram voice note.

Inter-agent messages (no `chat_id`) bypass the voice pipeline entirely — no TTS on internal fleet traffic.

### Modes (per-agent)

| Mode | Behaviour |
|------|-----------|
| `text` | Always reply as text, never produce audio |
| `voice` | Always reply as audio, even for text input |
| `auto` | Reply as audio only when the inbound message was a voice note |

### Inbound transcription (`transcribeInbound`)

Agents in `voice` or `auto` mode always get inbound voice notes transcribed: the router runs faster-whisper and replaces the attachment with an `[Hang átirat]: ...` line in the prompt.

For `text`-mode agents this is **off by default** (the agent receives the raw voice attachment, as before). Turn it on explicitly:

- per agent: `"voice": { "transcribeInbound": true }` in the agent's `agent-config.json` (or `PUT /api/agents/:id/voice-config { "transcribeInbound": true }`);
- install-wide default: `VOICE_TRANSCRIBE_INBOUND=1` in `.env` (read at dashboard start). A per-agent `"transcribeInbound": false` opts that agent back out.

Each transcription is a local faster-whisper run, so enabling it for many agents costs CPU time per voice note.

Transcription runs on the CPU with the `int8` compute type by default. On a host with an NVIDIA GPU this can be changed in `.env` (read at dashboard start):

- `MARVEEN_WHISPER_DEVICE`: `cpu` (default), `cuda` or `auto`;
- `MARVEEN_WHISPER_COMPUTE_TYPE`: `int8` (default), or another CTranslate2 name (`default`, `auto`, `int8_float32`, `int8_float16`, `int8_bfloat16`, `int16`, `float16`, `float32`, `bfloat16`). On a GPU, typically `int8_float16` or `float16`.

An unknown value keeps the default (the transcriber writes this to its stderr, which the dashboard logs only for a failed transcription). `cuda` needs the CUDA libraries (cuBLAS, cuDNN) to be found by the transcription process; without them the transcript is missing. The Discord voice-channel daemon stays on the CPU either way.

**Your own transcriber in front of Whisper (optional).** If the host has an executable `~/.local/share/marveen-voice/stt-engine`, it gets the voice notes of agents set to Hungarian alone first: `stt-engine <audio file>`, with only the transcript on its stdout. After a non-zero exit, an empty text or 40 seconds, Whisper transcribes the note. Of the environment the program gets only `PATH` and `HOME`. Marveen ships no such file; once it is removed or renamed, Whisper does the next note.

### Voice models

TTS uses Piper ONNX models. Models are stored in `~/.local/share/marveen-voice/voices/`.

Included by default (Hungarian):
- `hu_HU-imre-medium` — male voice (default)
- `hu_HU-anna-medium` — female voice

Any other language or voice can be dropped into the same directory — the dashboard will pick it up automatically.

### Installation

Dashboard → agent detail → **Settings** tab → **Reply mode (voice/text)** → **Install** button. One click installs the Whisper and Piper toolkit locally. One-time setup, no root required.

### Configuration

Mode and voice model are configurable per agent from the dashboard (agent detail → Settings tab → Reply mode (voice/text)) or via REST API:

```
GET  /api/agents/:id/voice-config
PUT  /api/agents/:id/voice-config   { responseMode, voiceModel, transcribeInbound, pitchSemitones, speed }
```

Per-agent voice style: `pitchSemitones` (-6..+6, default 0) and `speed` (0.8..1.25, default 1.0) let one Piper model sound different per agent (e.g. Imre at +2 semitones, 1.05 tempo). ffmpeg applies it at the ogg/opus conversion (`asetrate` + `aresample` + `atempo`, sample rate from the model's `.onnx.json`). It applies to TTS calls that name the agent (`?agent=`, the directive's shape). The installed `_vtools.py` must be refreshed for it to take effect (re-run `scripts/install-voice.sh`).

Settings persist in the agent's `agent-config.json`.

---

### Notes

Piper models are monolingual per model file. The Hungarian models (`hu_HU-*`) apply Hungarian letter-to-sound rules to all input — English technical terms will be pronounced using Hungarian phonemes and may sound incorrect. Keep English jargon out of TTS strings where possible. `speak()` rewrites the words listed in `scripts/voice/pronunciation-hu.json` into a Hungarian phonetic spelling before synthesis (whole-word, case-insensitive; a hyphenated or known glued Hungarian suffix is kept, words inside domains/paths/addresses are left alone). The installer copies the lexicon next to the installed `_vtools.py`; re-run the install after changing it.
