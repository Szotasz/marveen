import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ISSUE3219Y (#3219): on a headless box install-linux.sh shows the VPS / MCP warning and asks
// "Continue installation? (y/n) [y]" in English, but the answer check accepted only "i", so an English
// "y" aborted the install, and the abort line was Hungarian. This test runs the REAL warning block out
// of the shipped installer (set -e + an ERR trap, as in the installer) and pins:
//   - "y", "Y", "i", "I" and an empty answer (the default) continue;
//   - "n" stops the install with rc=0 and the abort line in the install language.

const ROOT = join(__dirname, '..', '..')
const LANG_FILE = join(ROOT, 'install-lang.sh')

/** The VPS warning block: from its comment to the closing fi before the channel setup. */
function vpsBlock(): string {
  const src = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
  const start = src.indexOf('# VPS/cloud MCP warning (headless only)')
  if (start < 0) throw new Error('VPS warning block not found')
  const end = src.indexOf('\nfi\n', start)
  if (end < 0) throw new Error('closing fi of the VPS warning block not found')
  return src.slice(start, end + '\nfi'.length)
}

function runBlock(answer: string, lang: 'hu' | 'en') {
  const dir = mkdtempSync(join(tmpdir(), 'marveen-vps-block-'))
  const script = [
    'set -e',
    'on_error() { echo "TRAP_FIRED line $1"; exit 1; }',
    "trap 'on_error $LINENO' ERR",
    `MARVEEN_LANG=${lang}`,
    'IS_HEADLESS=true',
    `source ${JSON.stringify(LANG_FILE)}`,
    // Interactive run: ni_answer's non-zero falls through to the read.
    'ni_answer() { return 1; }',
    vpsBlock(),
    'echo REACHED_THE_END',
  ].join('\n')
  const file = join(dir, 'block.sh')
  writeFileSync(file, script)
  try {
    const out = execFileSync('/bin/bash', [file], { encoding: 'utf-8', input: `${answer}\n`, stdio: ['pipe', 'pipe', 'pipe'] })
    return { code: 0, out }
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
  }
}

describe('install-linux.sh: the VPS / MCP warning accepts the answer of the prompt language (ISSUE3219Y)', () => {
  it.each(['y', 'Y', 'i', 'I', ''])('English install: %j continues', (answer) => {
    const { code, out } = runBlock(answer, 'en')
    expect(out).toContain('REACHED_THE_END')
    expect(out).not.toContain('aborted')
    expect(out).not.toContain('TRAP_FIRED')
    expect(code).toBe(0)
  })

  it.each(['i', 'I', 'y', ''])('Hungarian install: %j continues', (answer) => {
    const { code, out } = runBlock(answer, 'hu')
    expect(out).toContain('REACHED_THE_END')
    expect(out).not.toContain('megszakítva')
    expect(code).toBe(0)
  })

  it('English install: "n" stops with rc=0 and an English abort line', () => {
    const { code, out } = runBlock('n', 'en')
    expect(out).not.toContain('REACHED_THE_END')
    expect(out).toContain('Installation aborted. Disable the MCP connectors you do not need, then run the installer again.')
    expect(out).not.toMatch(/megszak[ií]tva/)
    expect(out).not.toContain('TRAP_FIRED')
    expect(code).toBe(0)
  })

  it('Hungarian install: "n" stops with rc=0 and a Hungarian abort line', () => {
    const { code, out } = runBlock('n', 'hu')
    expect(out).not.toContain('REACHED_THE_END')
    expect(out).toContain('Telepítés megszakítva. Tiltsd le a felesleges MCP-ket, majd futtasd újra.')
    expect(code).toBe(0)
  })
})
