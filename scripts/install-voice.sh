#!/usr/bin/env bash
# Voice components installer for the Marveen agent fleet.
#
# Installs: faster-whisper (STT) + piper-tts (TTS) + ffmpeg/libopus
#           + Hungarian TTS voice models (imre, anna) + fleet helper scripts.
#
# Usage:
#   ./scripts/install-voice.sh                     # installs to ~/.local/share/marveen-voice
#   INSTALL_DIR=/custom/path ./scripts/install-voice.sh
#
# Safe to re-run (idempotent): skips already-completed steps.
# Opt-in: this script is NOT run by the main dashboard installer.
set -euo pipefail

DEST="${INSTALL_DIR:-$HOME/.local/share/marveen-voice}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VOICE_SRC="$REPO_ROOT/scripts/voice"

HF_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main"
VOICES=(
  "hu/hu_HU/imre/medium/hu_HU-imre-medium"
  "hu/hu_HU/anna/medium/hu_HU-anna-medium"
)

_pass() { echo "    [PASS] $*"; }
_fail() { echo "    [FAIL] $*" >&2; exit 1; }
_skip() { echo "    [SKIP] $*"; }
_step() { echo ""; echo "==> $*"; }

# --- Preflight: no existing install check (for test isolation) ---
if [[ "${VOICE_PREFLIGHT_CHECK:-}" == "1" ]]; then
  [[ -d "$DEST/venv" ]] && _fail "Existing venv found at $DEST/venv -- test isolation violated"
  [[ -f "$DEST/voices/hu_HU-imre-medium.onnx" ]] && _fail "Voice model already present -- test isolation violated"
  echo "==> Preflight OK: $DEST is clean"
fi

echo "==> Voice component installer"
echo "    Target: $DEST"

# --- Step 1: System dependencies ---
_step "[1/5] System dependencies (ffmpeg + libopus + python3-venv)"
_has_ffmpeg_opus() {
  # ffmpeg -encoders exits 1 (no input file); capture output before grep
  # so pipefail doesn't turn a successful grep into a failure.
  command -v ffmpeg &>/dev/null || return 1
  local _enc
  _enc=$(ffmpeg -encoders 2>&1 || true)
  echo "$_enc" | grep -q libopus
}
_has_python_venv() {
  python3 -m venv --help &>/dev/null 2>&1
}

# SKIP_SYSTEM_DEPS=1: skip the apt-get step (used by the dashboard installer
# which has already verified deps are present and runs without root).
if [[ "${SKIP_SYSTEM_DEPS:-}" == "1" ]]; then
  _has_ffmpeg_opus || _fail "ffmpeg + libopus missing -- install manually: sudo apt-get install -y ffmpeg"
  _has_python_venv || _fail "python3-venv missing -- install manually: sudo apt-get install -y python3-venv python3"
  _skip "SKIP_SYSTEM_DEPS=1: skipping apt-get step"
elif command -v apt-get &>/dev/null; then
  PKGS=()
  _has_ffmpeg_opus       || PKGS+=(ffmpeg)
  _has_python_venv       || PKGS+=(python3-venv python3)
  command -v curl &>/dev/null || PKGS+=(curl)
  if [[ ${#PKGS[@]} -gt 0 ]]; then
    echo "    Installing: ${PKGS[*]}"
    apt-get update -qq 2>&1 | tail -3
    apt-get install -y --no-install-recommends "${PKGS[@]}" 2>&1 | tail -5
  else
    _skip "apt packages already present"
  fi
else
  command -v ffmpeg  || _fail "ffmpeg not found (non-apt system, install manually)"
  _has_ffmpeg_opus   || _fail "ffmpeg has no libopus encoder"
  _has_python_venv   || _fail "python3-venv not available"
  _skip "non-apt system, system deps assumed present"
fi
_has_ffmpeg_opus || _fail "ffmpeg + libopus check failed after install"
_pass "ffmpeg + libopus OK"

# --- Step 2: Python venv ---
_step "[2/5] Python venv"
mkdir -p "$DEST/voices"
# The gate measures a WORKING venv, not a directory. An interrupted or partial
# earlier run can leave a few-kilobyte venv stub behind, whose bin/ holds the
# python symlinks but no pip at all. `-d` is true for such a stub, so every
# re-run SKIPs this step and step 3 dies on
# `venv/bin/pip: No such file or directory` -- and retrying never helps, because
# each attempt takes the same SKIP. bin/python is not a usable probe either; the
# stub has it. bin/pip is what step 3 actually calls, so that is what decides.
# A stub found here is rebuilt rather than merely reported, since re-running
# cannot otherwise recover the install.
if [[ ! -x "$DEST/venv/bin/pip" ]]; then
  if [[ -d "$DEST/venv" ]]; then
    echo "    Unusable venv at $DEST/venv (no bin/pip) -- rebuilding"
    # Scope: this removes the venv only. The sibling $DEST/voices holds the
    # downloaded TTS models and must survive.
    rm -rf "$DEST/venv"
  fi
  python3 -m venv "$DEST/venv"
  _pass "venv created at $DEST/venv"
else
  _skip "venv exists"
fi

# --- Step 3: Python packages ---
_step "[3/5] Python packages (faster-whisper + piper-tts)"
# PyAV 19 dropped the metadata_errors kwarg of av.open(), which faster-whisper
# 1.2.1 passes on every transcribe: the import check still succeeds, and STT
# then dies with "open() got an unexpected keyword argument 'metadata_errors'".
AV_PIN="av<19"
if "$DEST/venv/bin/python" -c "import faster_whisper, piper" 2>/dev/null; then
  _skip "packages already installed"
else
  "$DEST/venv/bin/pip" install --quiet faster-whisper piper-tts "$AV_PIN"
  _pass "faster-whisper + piper-tts installed"
fi
"$DEST/venv/bin/python" -c "import faster_whisper, piper" || _fail "package import check failed"
# Enforced on the skip path too, so an existing venv that already pulled av 19
# gets repaired by a re-run.
if ! "$DEST/venv/bin/python" -c "import av, sys; sys.exit(int(av.__version__.split('.')[0]) >= 19)" 2>/dev/null; then
  "$DEST/venv/bin/pip" install --quiet "$AV_PIN"
fi
"$DEST/venv/bin/python" -c "import av, sys; sys.exit(int(av.__version__.split('.')[0]) >= 19)" \
  || _fail "PyAV >= 19 is incompatible with faster-whisper (av.open metadata_errors)"
_pass "PyAV pinned below 19"

# --- Step 4: Hungarian voice models ---
_step "[4/5] Hungarian TTS voice models"
MIN_ONNX_BYTES=50000000

for voice_path in "${VOICES[@]}"; do
  name="$(basename "$voice_path")"
  onnx="$DEST/voices/${name}.onnx"
  json="$DEST/voices/${name}.onnx.json"
  url_base="${HF_BASE}/${voice_path}"

  existing_size=0
  if [[ -f "$onnx" ]]; then
    existing_size=$(stat -c%s "$onnx" 2>/dev/null || stat -f%z "$onnx" 2>/dev/null || echo 0)
  fi

  if [[ "$existing_size" -ge "$MIN_ONNX_BYTES" ]]; then
    _skip "${name}: present (${existing_size} bytes)"
    continue
  fi

  echo "    Downloading ${name} (~63MB)..."
  curl -sSL --retry 3 --retry-delay 3 --connect-timeout 30 -o "$onnx" "${url_base}.onnx" \
    || { rm -f "$onnx"; _fail "download failed: ${name}.onnx"; }
  curl -sSL --retry 3 --retry-delay 3 --connect-timeout 30 -o "$json" "${url_base}.onnx.json" \
    || { rm -f "$json"; _fail "download failed: ${name}.onnx.json"; }

  size=$(stat -c%s "$onnx" 2>/dev/null || stat -f%z "$onnx")
  [[ "$size" -ge "$MIN_ONNX_BYTES" ]] || _fail "${name}.onnx too small (${size} bytes) -- download incomplete"
  _pass "${name}: ${size} bytes"
done

# --- Step 5: Helper scripts ---
_step "[5/5] Installing fleet helper scripts"
cp "$VOICE_SRC/_vtools.py" "$DEST/_vtools.py"
cp "$VOICE_SRC/stt.sh"     "$DEST/stt.sh"
cp "$VOICE_SRC/tts.sh"     "$DEST/tts.sh"
cp "$VOICE_SRC/canary.sh"  "$DEST/canary.sh"
# The pronunciation lexicon is read next to _vtools.py (the installed copy).
cp "$VOICE_SRC/pronunciation-hu.json" "$DEST/pronunciation-hu.json"
chmod +x "$DEST/stt.sh" "$DEST/tts.sh" "$DEST/_vtools.py"
_pass "stt.sh, tts.sh, _vtools.py, pronunciation-hu.json deployed"

# --- Optional: Discord voice-channel libraries (DISCORDVOICE1204) ---
# Only with DISCORD_VOICE_DEPS=1: the Discord plugin's voice channels (DISCORD_VOICE) load
# @discordjs/voice from $DEST/js at run time; the plugin's own package.json stays the official one.
if [[ "${DISCORD_VOICE_DEPS:-}" == "1" ]]; then
  _step "[+] Discord voice-channel libraries (DISCORD_VOICE_DEPS=1)"
  command -v npm &>/dev/null || _fail "npm missing -- needed for the Discord voice-channel libraries"
  mkdir -p "$DEST/js"
  cp "$VOICE_SRC/discord-js/package.json" "$VOICE_SRC/discord-js/package-lock.json" "$DEST/js/"
  # Lockfile-pinned, and no install scripts run: the DAVE encryption binding ships as a prebuilt package.
  npm ci --ignore-scripts --no-audit --no-fund --prefix "$DEST/js" >/dev/null \
    || _fail "npm ci failed in $DEST/js"
  # The Opus encoder checked is the copy prism-media (under @discordjs/voice) loads, and it must be the pinned one.
  (cd "$DEST/js" && node -e "
    const p = require('path'), voice = p.dirname(require.resolve('@discordjs/voice'));
    const prism = p.dirname(require.resolve('prism-media', { paths: [voice] }));
    const opus = require.resolve('opusscript/package.json', { paths: [prism] });
    require('@snazzah/davey'); require(p.dirname(opus));
    const got = require(opus).version, want = require('./package.json').dependencies.opusscript;
    if (got !== want) { console.error('opusscript loaded by prism-media is ' + got + ', pinned ' + want); process.exit(1) }") \
    || _fail "the Discord voice libraries do not load from $DEST/js (or the Opus encoder is not the pinned one)"
  _pass "@discordjs/voice, DAVE and Opus encoder (the pinned opusscript) in $DEST/js"
fi

# --- Done ---
echo ""
echo "==> Installation complete: $DEST"
echo "    Voices: imre (hu_HU-imre-medium), anna (hu_HU-anna-medium)"
echo "    STT:    $DEST/stt.sh <file_id> [state_dir]"
echo "    TTS:    $DEST/tts.sh <voice> <chat_id> <text...>"
