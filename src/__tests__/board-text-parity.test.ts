// KANBANTEXTBIDI1203: the board text rule lives twice, in src/board-text.ts (the routes) and in
// scripts/kartya-es-ertesites.py (the fleet's card tool, which writes SQLite directly). Python's re has no \p, so
// the tool spells the set out. This test compares the two over EVERY code point, so they cannot drift apart.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { firstDisallowedBoardTextChar } from '../board-text.js'

const TOOL = join(__dirname, '..', '..', 'scripts', 'kartya-es-ertesites.py')
const PY = [
  'import importlib.util, sys',
  "spec = importlib.util.spec_from_file_location('kartya', sys.argv[1])",
  'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
  "print(','.join(str(c) for c in range(0x110000) if not 0xD800 <= c <= 0xDFFF and m.tiltott_karakter(chr(c))))",
].join('\n')

describe('board text rule: the TypeScript and the Python copy are the same set (KANBANTEXTBIDI1203)', () => {
  it('every code point gets the same answer', () => {
    const ts: number[] = []
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      if (firstDisallowedBoardTextChar(String.fromCodePoint(cp)) !== null) ts.push(cp)
    }
    // positive control: the set is the one the rule names (65 Cc minus \t \n \r, plus the 12 Bidi_Control)
    expect(ts).toHaveLength(65 - 3 + 12)
    expect(ts).toEqual(expect.arrayContaining([0x00, 0x1b, 0x7f, 0x85, 0x9f, 0x061c, 0x200e, 0x202e, 0x2066, 0x2069]))
    expect(ts).not.toEqual(expect.arrayContaining([0x09]))
    for (const allowed of [0x09, 0x0a, 0x0d, 0x200d, 0x20]) expect(ts).not.toContain(allowed)

    const py = spawnSync('python3', ['-I', '-c', PY, TOOL], { encoding: 'utf8', timeout: 60_000 })
    expect(py.status, py.stderr).toBe(0)
    expect(py.stdout.trim().split(',').map(Number)).toEqual(ts)
  })
})
