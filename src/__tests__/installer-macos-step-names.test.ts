import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Ollama, its model, Whisper and ffmpeg used to run under the step name
// "configuration": an error there, and the minutes of a download, were blamed on
// a step that had already finished. Each download now runs under its own name.
//
// The REAL part of install-macos.sh runs here, from the Ollama block to the next
// step, under `set -e` and an ERR trap. Every stub writes down the step it was
// called in, so the test sees what the operator would be told at that moment.

const ROOT = join(__dirname, '..', '..')
const MACOS = readFileSync(join(ROOT, 'install-macos.sh'), 'utf-8')

const START = MACOS.indexOf('# Ollama + nomic-embed-text (szemantikus')
const END = MACOS.indexOf('INSTALL_STEP="bumblebee"')
const PART = MACOS.slice(START, END)

interface Mac {
  /** What is on the machine before the run. */
  has?: string[]
  /** The model is already downloaded. */
  model?: boolean
  /** Calls that fail, by their beginning. */
  fails?: string[]
  /** The Ollama service answers from the start. */
  running?: boolean
  whisper?: string
}

function run({ has = ['brew'], model = false, fails = [], running = false, whisper = '' }: Mac = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'marveen-steps-'))
  const script = [
    'set -e',
    'trap \'echo "TRAP_FIRED in $INSTALL_STEP"; exit 1\' ERR',
    'GREEN=""; ORANGE=""; RED=""; NC=""; DIM=""',
    '_t() { echo "$1"; }',
    'warn() { echo "warn: $*"; }',
    `HOME="${dir}"; LOG="${dir}/calls"; : > "$LOG"`,
    `mkdir "${dir}/has"`,
    ...has.map((name) => `: > "${dir}/has/${name}"`),
    running ? `: > "${dir}/up"` : ':',
    model ? `: > "${dir}/model"` : ':',
    `MARVEEN_WHISPER="${whisper}"`,
    'uname() { echo arm64; }',
    // The service starts in the background: the wait for it really waits, for 5 seconds at most.
    `sleep() { local n; for n in {1..500}; do [ ! -e "${dir}/up" ] || return 0; /bin/sleep 0.01; done; }`,
    // A `command` function shadows the builtin: only what `has` names is installed.
    `command() { if [ "$1" = -v ]; then [ -e "${dir}/has/$2" ]; else builtin command "$@"; fi; }`,
    // did <call>: writes the call down with its step, and fails when the test says so.
    'did() {',
    '  echo "$INSTALL_STEP: $*" >> "$LOG"',
    `  case "$*" in ${fails.map((f) => `"${f}"*) return 1 ;;`).join(' ')} esac`,
    '  return 0',
    '}',
    `brew() { did brew "$@" || return 1; : > "${dir}/has/$2"; }`,
    'pipx() { did pipx "$@"; }',
    'curl() {',
    `  case "$*" in *localhost:11434*) [ -e "${dir}/up" ]; return ;; esac`,
    '  did curl "$@" || return 1',
    `  echo ': > "${dir}/has/ollama"'`,
    '}',
    'ollama() {',
    '  case "$1" in',
    `    serve) did ollama serve && : > "${dir}/up" ;;`,
    `    list) if [ -e "${dir}/model" ]; then echo "nomic-embed-text:latest"; fi ;;`,
    `    pull) did ollama "$@" || return 1; : > "${dir}/model" ;;`,
    '  esac',
    '}',
    'INSTALL_STEP="configuration"',
    PART,
    'wait',
    'echo "REACHED_THE_END in $INSTALL_STEP"',
  ].join('\n')
  const file = join(dir, 'part.sh')
  writeFileSync(file, script)
  // /bin/bash deliberately: on macOS that is bash 3.2, the shell the installer runs under.
  const r = spawnSync('/bin/bash', [file], { encoding: 'utf-8' })
  return { code: r.status, out: r.stdout + r.stderr, calls: readFileSync(join(dir, 'calls'), 'utf-8').split('\n').filter(Boolean) }
}

const SKIPPED = 'warn: macos.ollama_skipped\n    macos.ollama_skipped_hint\n'

describe('install-macos.sh: each long download has a step name of its own', () => {
  it('on a Mac with nothing but Homebrew: engine, model and media tools, in this order', () => {
    const { code, out, calls } = run()

    expect(calls).toEqual([
      'ollama: brew install ollama',
      'ollama: ollama serve',
      'search-model: ollama pull nomic-embed-text',
      'media-tools: brew install ffmpeg',
    ])
    expect(out).toContain('macos.ollama_done')
    expect(out).toContain('REACHED_THE_END in media-tools')
    expect(code).toBe(0)
  })

  it('without Homebrew the engine comes from ollama.com, under the same name', () => {
    const { code, calls } = run({ has: [] })

    expect(calls).toEqual([
      'ollama: curl -fsSL https://ollama.com/install.sh',
      'ollama: ollama serve',
      'search-model: ollama pull nomic-embed-text',
    ])
    expect(code).toBe(0)
  })

  it('a Whisper that was asked for is a media tool', () => {
    const { code, calls } = run({ has: ['brew', 'pipx', 'ollama', 'ffmpeg'], running: true, model: true, whisper: 'y' })

    expect(calls).toEqual(['media-tools: pipx install mlx-whisper'])
    expect(code).toBe(0)
  })

  it('a Mac that has everything downloads nothing', () => {
    const { code, out, calls } = run({ has: ['brew', 'ollama', 'ffmpeg'], running: true, model: true })

    expect(calls).toEqual([])
    for (const line of ['macos.ollama_installed', 'macos.ollama_done', 'macos.whisper_optional', 'macos.ffmpeg_done']) expect(out).toContain(line)
    expect(out).not.toContain('warn:')
    expect(out).not.toContain('downloading')
    expect(code).toBe(0)
  })
})

describe('install-macos.sh: a failed download is skipped, and the install goes on', () => {
  it('no engine: the model is not tried', () => {
    const { code, out, calls } = run({ fails: ['brew install ollama', 'curl'] })

    expect(calls).toEqual([
      'ollama: brew install ollama',
      'ollama: curl -fsSL https://ollama.com/install.sh',
      'media-tools: brew install ffmpeg',
    ])
    expect(out).toContain(SKIPPED)
    expect(out.split('macos.ollama_skipped\n')).toHaveLength(2)
    expect(out).not.toContain('macos.ollama_done')
    expect(out).not.toContain('TRAP_FIRED')
    expect(out).toContain('REACHED_THE_END in media-tools')
    expect(code).toBe(0)
  })

  it('no model: the same warning', () => {
    const { code, out, calls } = run({ fails: ['ollama pull'] })

    expect(calls).toContain('search-model: ollama pull nomic-embed-text')
    expect(calls).toContain('media-tools: brew install ffmpeg')
    expect(out).toContain(SKIPPED)
    expect(out).not.toContain('macos.ollama_done')
    expect(out).not.toContain('TRAP_FIRED')
    expect(out).toContain('REACHED_THE_END in media-tools')
    expect(code).toBe(0)
  })
})

describe('install-macos.sh: the step lines', () => {
  const steps = MACOS.split('\n').filter((l) => l.includes('INSTALL_STEP="')).map((l) => l.replace(/"$/, '').replace('INSTALL_STEP="', ''))

  it('stand between configuration and bumblebee, each once', () => {
    const from = steps.indexOf('configuration')
    expect(steps.slice(from, from + 5)).toEqual(['configuration', 'ollama', 'search-model', 'media-tools', 'bumblebee'])
    expect(new Set(steps).size).toBe(steps.length)
  })

  // The desktop installer reads the steps from this file, and only from the beginning of a line.
  it('begin at the first column, every one of them', () => {
    for (const step of steps) expect(step).toMatch(/^[a-z-]+$/)
  })
})
