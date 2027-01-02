import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ISSUE3219Y (#3219), the same bug class as the VPS warning: in an English install the swap and the
// Whisper prompts ask "(y/n)", but the answer check accepted only "i", so an interactive "y" silently
// skipped the swap file or the Whisper install. This test runs the REAL blocks out of the shipped
// install-linux.sh (set -e + an ERR trap, as in the installer) with stubs, interactively (ni_answer
// falls through to the read), and pins: "y", "Y", "i", "I" take the action, "n" skips it.

const ROOT = join(__dirname, '..', '..')
const LANG_FILE = join(ROOT, 'install-lang.sh')
const SRC = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')

function block(startMarker: string, endMarker: string): string {
  const start = SRC.indexOf(startMarker)
  if (start < 0) throw new Error(`block start not found: ${startMarker}`)
  const end = SRC.indexOf(endMarker, start)
  if (end < 0) throw new Error(`block end not found after: ${startMarker}`)
  return SRC.slice(start, end + endMarker.length)
}

// The RAM check: low RAM (1 GB) and no swap, so the swap prompt is asked.
// "Is there a /swapfile" must not be asked about the machine running the test: the two checks look at a path that is not there.
const SWAP_BLOCK = block('# RAM check: npm build can fail on low-memory instances', '\nfi\n')
  .replace('[ -e /swapfile ] || [ -L /swapfile ]', '[ -e /nonexistent/swapfile ] || [ -L /nonexistent/swapfile ]')
if (!SWAP_BLOCK.includes('/nonexistent/swapfile')) throw new Error('the /swapfile checks were not moved')
const SWAP_STUBS = [
  'free() { printf "Mem: 1024\\nSwap: 0\\n"; }',
  'sudo() { echo "SUDO $*"; }',
  'swapon() { echo /swapfile; }',
].join('\n')

// The Whisper step: whisper is not installed, pipx is a stub.
const WHISPER_BLOCK = block('# --- Whisper (opcionalis) ---', '\nINSTALL_STEP="bumblebee"')
const WHISPER_STUBS = ['command() { return 1; }', 'pipx() { echo "PIPX $*"; }'].join('\n')

function run(code: string, stubs: string, answer: string, lang: 'hu' | 'en') {
  const dir = mkdtempSync(join(tmpdir(), 'marveen-yes-block-'))
  const script = [
    'set -e',
    'on_error() { echo "TRAP_FIRED line $1"; exit 1; }',
    "trap 'on_error $LINENO' ERR",
    `MARVEEN_LANG=${lang}`,
    `source ${JSON.stringify(LANG_FILE)}`,
    'ok() { echo "OK: $*"; }',
    'warn() { echo "WARN: $*"; }',
    'ni_answer() { return 1; }',
    stubs,
    code,
    'echo REACHED_THE_END',
  ].join('\n')
  const file = join(dir, 'block.sh')
  writeFileSync(file, script)
  const out = execFileSync('/bin/bash', [file], { encoding: 'utf-8', input: `${answer}\n`, stdio: ['pipe', 'pipe', 'pipe'] })
  expect(out).not.toContain('TRAP_FIRED')
  expect(out).toContain('REACHED_THE_END')
  return out
}

describe('install-linux.sh: the swap prompt accepts the answer of the prompt language (ISSUE3219Y)', () => {
  it.each([
    ['y', 'en'],
    ['Y', 'en'],
    ['i', 'hu'],
    ['I', 'hu'],
  ] as const)('%j (%s) creates the swap file', (answer, lang) => {
    const out = run(SWAP_BLOCK, SWAP_STUBS, answer, lang)
    expect(out).toContain('SUDO fallocate -l 2G /swapfile')
    expect(out).not.toContain('Swap kihagyva')
  })

  it('English "n" skips it', () => {
    const out = run(SWAP_BLOCK, SWAP_STUBS, 'n', 'en')
    expect(out).not.toContain('SUDO fallocate')
    expect(out).toContain('Swap kihagyva')
  })
})

describe('install-linux.sh: the Whisper prompt accepts the answer of the prompt language (ISSUE3219Y)', () => {
  it.each([
    ['y', 'en'],
    ['Y', 'en'],
    ['i', 'hu'],
    ['I', 'hu'],
  ] as const)('%j (%s) installs Whisper', (answer, lang) => {
    const out = run(WHISPER_BLOCK, WHISPER_STUBS, answer, lang)
    expect(out).toContain('PIPX install openai-whisper')
  })

  it('English "n" skips it', () => {
    const out = run(WHISPER_BLOCK, WHISPER_STUBS, 'n', 'en')
    expect(out).not.toContain('PIPX')
    expect(out).toContain('Kihagyva')
  })
})
