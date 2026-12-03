// SRCBIDI1203: no tracked text file may hold a raw invisible code point a reviewer cannot see in a diff.
// A raw bidi control can reorder what a reader sees against what the parser runs ("Trojan Source"),
// and a raw zero-width or tag character hides inside a string or a regex class. Write them as
// escapes instead; the escape is the same value to the program and visible to the reader.
//
// Forbidden, raw, anywhere in a tracked UTF-8 file:
//   - every Bidi_Control code point (the 12 of them, U+061C, U+200E-U+200F, U+202A-U+202E, U+2066-U+2069);
//   - the zero-width marks U+200B, U+200C and U+2060-U+2064;
//   - U+FEFF anywhere except as the very first character of a file (a byte-order mark, which
//     install-windows.ps1 needs for Windows PowerShell 5.1);
//   - the Unicode tag block U+E0000-U+E007F.
// Allowed on purpose: U+200D (the zero-width joiner inside emoji sequences in docs and plugin
// messages) and the variation selectors (emoji presentation). Measured on develop a6894dc0 before
// this test: the forbidden set had 29 raw hits on 21 lines in 14 files, all escaped in the same change.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')

const BIDI_CONTROL = /\p{Bidi_Control}/u

function isForbiddenRaw(cp: number, atFileStart: boolean): boolean {
  if (BIDI_CONTROL.test(String.fromCodePoint(cp))) return true
  if (cp === 0x200b || cp === 0x200c) return true
  if (cp >= 0x2060 && cp <= 0x2064) return true
  if (cp === 0xfeff) return !atFileStart
  if (cp >= 0xe0000 && cp <= 0xe007f) return true
  return false
}

const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`

/** One finding per forbidden code point: "file:line:column U+XXXX". */
function findRawInvisible(file: string, text: string): string[] {
  const out: string[] = []
  let line = 1
  let col = 0
  let index = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    col++
    if (isForbiddenRaw(cp, index === 0)) out.push(`${file}:${line}:${col} ${hex(cp)}`)
    if (cp === 0x0a) { line++; col = 0 }
    index += ch.length
  }
  return out
}

const decoder = new TextDecoder('utf-8', { fatal: true })

function trackedTextFiles(): Array<[string, string]> {
  const names = execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
  const out: Array<[string, string]> = []
  for (const name of names) {
    let buf: Buffer
    try {
      buf = readFileSync(join(ROOT, name))
    } catch {
      continue // a deleted-but-staged path or a submodule entry: nothing to read
    }
    let text: string
    try {
      text = decoder.decode(buf)
    } catch {
      continue // not UTF-8: a binary asset, not source a reviewer reads as text
    }
    out.push([name, text])
  }
  return out
}

describe('raw invisible code points in tracked files (SRCBIDI1203)', () => {
  it('the rule catches each class and spares what it should (built from integers, so this file stays ASCII)', () => {
    const forbidden = [0x061c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0x200b, 0x200c, 0x2060, 0x2064, 0xe0000, 0xe0041, 0xe007f]
    for (const cp of forbidden) expect(isForbiddenRaw(cp, false), hex(cp)).toBe(true)
    // the 12 Bidi_Control code points are all in
    let bidi = 0
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      if (BIDI_CONTROL.test(String.fromCodePoint(cp))) { bidi++; expect(isForbiddenRaw(cp, false), hex(cp)).toBe(true) }
    }
    expect(bidi).toBe(12)
    const allowed = [0x41, 0x0a, 0x00e1, 0x200d, 0xfe0f, 0x00ad, 0x2028, 0xe0080, 0x1f600]
    for (const cp of allowed) expect(isForbiddenRaw(cp, false), hex(cp)).toBe(false)
    expect(isForbiddenRaw(0xfeff, true)).toBe(false)
    expect(isForbiddenRaw(0xfeff, false)).toBe(true)
  })

  it('a finding names the file, the line, the column and the code point', () => {
    const zw = String.fromCodePoint(0x200b)
    const rlo = String.fromCodePoint(0x202e)
    const bom = String.fromCodePoint(0xfeff)
    const tag = String.fromCodePoint(0xe0041)
    const text = `${bom}first\nab${zw}c\n${String.fromCodePoint(0x1f600)}${rlo}x${bom}\n${tag}`
    expect(findRawInvisible('f.ts', text)).toEqual([
      'f.ts:2:3 U+200B',
      'f.ts:3:2 U+202E',
      'f.ts:3:4 U+FEFF',
      'f.ts:4:1 U+E0041',
    ])
  })

  it('no tracked UTF-8 file holds one raw: write it as an escape instead', () => {
    const files = trackedTextFiles()
    // positive control: the walk really read the repository, not an empty list
    expect(files.length).toBeGreaterThan(1000)
    expect(files.some(([n]) => n === 'src/web/skill-quarantine.ts')).toBe(true)
    const findings = files.flatMap(([name, text]) => findRawInvisible(name, text))
    expect(findings, findings.join('\n')).toEqual([])
  })
})
