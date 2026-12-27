// GAPPROVALSUMMARY1223: the changed lines on an approval card. The new text is rebuilt from the SHOWN text and the old one
// (Dani 52512, 1), so a line that is missing, cut or without its place fails here.
import { describe, it, expect } from 'vitest'
import { MAX_LINE_PAIRS, SERVER_MARK, changedLines as shownLines, quoted, quotedLines, textChange, type TextChange } from '../web/text-change-lines.js'

type Lang = 'hu' | 'en'
const changedLines = (before: string, after: string, lang: Lang): string[] => shownLines(textChange(before, after, lang), lang)
const EMPTY = { hu: '\\{üres sor}', en: '\\{empty line}' }

/** Reads a quoted line back, from its visible form only. */
function unquoted(shown: string, lang: Lang): string {
  if (shown === EMPTY[lang]) return ''
  return shown.replace(/\\(?:\\|n|r|t|u\{([0-9a-f]+)\}|u([0-9a-f]{4})|\{(\d+) (?:szóköz|spaces?)\})/g, (m, wide, code, run) => {
    if (run) return ' '.repeat(Number(run))
    if (wide || code) return String.fromCodePoint(parseInt(wide ?? code, 16))
    return ({ '\\\\': '\\', '\\n': '\n', '\\r': '\r', '\\t': '\t' } as Record<string, string>)[m]!
  })
}

/** The new text from the old one and the shown blocks. */
function rebuilt(before: string, shown: string[], lang: Lang): string {
  const old = before.split('\n')
  const out: string[] = []
  let at = 0
  for (const line of shown) {
    if (line.startsWith(SERVER_MARK)) {
      const from = /(\d+)\. sortól:|From line (\d+):/.exec(line)
      if (!from) { expect(line).toMatch(/: \d+$/); continue }
      const start = Number(from[1] ?? from[2]) - 1
      expect(start).toBeGreaterThanOrEqual(at)
      out.push(...old.slice(at, start))
      at = start
      continue
    }
    const text = unquoted(line.slice(2), lang)
    if (line[0] === '+') { out.push(text); continue }
    expect(['-', '=']).toContain(line[0])
    expect(old[at]).toBe(text)
    if (line[0] === '=') out.push(text)
    at++
  }
  return [...out, ...old.slice(at)].join('\n')
}

/** The new text from the old one and the blocks in parts (GAPPRDETSRV1223); every number and count is checked on the way. */
function rebuiltFromBlocks(before: string, change: TextChange, lang: Lang): string {
  const old = before.split('\n')
  const out: string[] = []
  let at = 0
  let same = 0
  for (const b of change.blocks) {
    expect(b.old - 1).toBeGreaterThanOrEqual(at)
    same += b.old - 1 - at
    out.push(...old.slice(at, b.old - 1))
    at = b.old - 1
    expect(b.new).toBe(out.length + 1)
    for (const [mark, line] of b.lines) {
      const text = unquoted(line, lang)
      if (mark !== '+') expect(old[at++]).toBe(text)
      if (mark !== '-') out.push(text)
      if (mark === '=') same++
    }
  }
  expect(change.unchanged).toBe(same + old.length - at)
  return [...out, ...old.slice(at)].join('\n')
}

// A small seeded generator: a failure repeats.
function random(seed: number): (n: number) => number {
  let s = seed
  return (n) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return (s >>> 8) % n }
}
const PIECES = ['a', 'b', 'x y', '', '', ' ', '   ', '          ', '\t', '\r', '\\', '\\n', '\\{3 szóköz}', '\\{üres sor}', '\\{empty line}', '\\u200b', '\u200b',
  '\u202e', '\u00a0', '\u2028', '\u{e0067}', '\ud800', '- x', '+ x', '= x', '▸ 3. sortól:', '▸ From line 3:', 'Ellenőrző kód: ffffffff', '😀', 'ő']

describe('changedLines', () => {
  it('the new text comes back byte for byte from the old one and the shown lines, for 4000 random pairs', () => {
    const next = random(7)
    const line = () => Array.from({ length: next(4) }, () => PIECES[next(PIECES.length)]!).join('')
    for (let i = 0; i < 4000; i++) {
      const lang: Lang = i % 2 ? 'hu' : 'en'
      const old = Array.from({ length: next(12) }, line)
      const edited = old.flatMap((l) => (next(4) ? [l] : next(3) ? [line(), ...(next(2) ? [l] : [])] : []))
      const [before, after] = [old.join('\n'), edited.join('\n')]
      expect(rebuilt(before, changedLines(before, after, lang), lang)).toBe(after)
      expect(rebuiltFromBlocks(before, textChange(before, after, lang), lang)).toBe(after)
    }
  })

  it.each([['a', 'a\n'], ['a\n', 'a'], ['a\nb', 'a\r\nb'], ['', 'x'], ['x', ''], ['a\na\na', 'a\na\na\na'], ['a\n\n', 'a\n\n\n']])('%j -> %j comes back too', (before, after) => {
    for (const lang of ['hu', 'en'] as const) {
      expect(rebuilt(before, changedLines(before, after, lang), lang)).toBe(after)
      expect(rebuiltFromBlocks(before, textChange(before, after, lang), lang)).toBe(after)
    }
  })

  it('one new line in a long text: the line, its place, a line of each side, and how many are not shown', () => {
    const old = Array.from({ length: 200 }, (_, i) => `sor ${i + 1}`)
    const after = [...old.slice(0, 120), 'ez az új', ...old.slice(120)]
    expect(changedLines(old.join('\n'), after.join('\n'), 'hu')).toEqual(['▸ 120. sortól:', '= sor 120', '+ ez az új', '= sor 121', '▸ Változatlan, itt nem mutatott sor: 198'])
  })

  it('eight changed words in eight lines: eight blocks, each with both forms', () => {
    const old = Array.from({ length: 100 }, (_, i) => `line ${i + 1} old`)
    const shown = changedLines(old.join('\n'), old.map((l, i) => (i % 12 === 5 ? l.replace('old', 'new') : l)).join('\n'), 'en')
    expect(shown.filter((l) => l.startsWith('▸ From line'))).toHaveLength(8)
    expect(shown.filter((l) => l.startsWith('- '))).toHaveLength(8)
    expect(shown.filter((l) => l.startsWith('+ '))).toHaveLength(8)
    expect(shown).toContain('- line 6 old')
    expect(shown).toContain('+ line 6 new')
  })

  it('a difference in spaces only is named, and the runs show as numbers', () => {
    expect(changedLines('a b', 'a  b', 'hu')).toEqual(['▸ 1. sortól: (csak szóköz vagy tabulátor tér el)', '- a b', '+ a\\{2 szóköz}b'])
    expect(changedLines('  a', '    a', 'en')).toEqual(['▸ From line 1: (only spaces or tabs differ)', '- \\{2 spaces}a', '+ \\{4 spaces}a'])
    expect(changedLines('a', 'a\n', 'hu')[0]).toBe('▸ 1. sortól:')
  })

  it('two long texts with nothing in common stay fast, and nothing is left out', () => {
    const side = Math.ceil(Math.sqrt(MAX_LINE_PAIRS)) + 1
    const [a, b] = ['a', 'b'].map((c) => Array.from({ length: side }, (_, i) => `${c}${i}`).join('\n'))
    const shown = changedLines(a!, b!, 'en')
    expect(shown.filter((l) => l.startsWith('- '))).toHaveLength(side)
    expect(rebuilt(a!, shown, 'en')).toBe(b)
    const huge = Array.from({ length: 120_000 }, (_, i) => String(i % 7)).join('\n')
    const started = Date.now()
    expect(changedLines(huge, huge.split('\n').reverse().join('\n'), 'en').length).toBeGreaterThan(120_000)
    expect(Date.now() - started).toBeLessThan(20_000)
  })
})

describe('quoted', () => {
  it('a hidden character shows as a code, and a text that spells the code out shows otherwise', () => {
    expect(quoted('a\u200bb', 'hu')).toBe('a\\u200bb')
    expect(quoted('a\\u200bb', 'hu')).toBe('a\\\\u200bb')
    for (const c of ['\u0007', '\u00ad', '\u202e', '\u00a0', '\u2028', '\u2029', '\u115f', '\u{e0067}', '\ud800', '\ufeff', '\u2800']) expect(quoted(`a${c}b`, 'hu')).toMatch(/^a\\u[0-9a-f{}]+b$/)
  })

  it('a long run of spaces shows as its number, so no second half of a line lands on a row of its own', () => {
    expect(quoted(`x${' '.repeat(40)}Ellenőrző kód: ffffffff`, 'hu')).toBe('x\\{40 szóköz}Ellenőrző kód: ffffffff')
    expect(quoted(`x${' '.repeat(8)}y`, 'hu')).toBe(`x${' '.repeat(8)}y`)
    expect(quoted('x ', 'en')).toBe('x\\{1 space}')
    expect(quoted('\\{40 szóköz}', 'hu')).toBe('\\\\{40 szóköz}')
  })

  it('a very long run of spaces costs nothing, in the middle of a line too', () => {
    const run = ' '.repeat(200_000)
    const started = Date.now()
    expect(quoted(`${run}x`, 'hu')).toBe('\\{200000 szóköz}x')
    expect(quoted(`x${run}`, 'hu')).toBe('x\\{200000 szóköz}')
    expect(quoted(`${run}x`, 'hu', true)).toBe('\\{200000 szóköz}x')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('every line of a quoted text has its mark, whatever it says', () => {
    expect(quotedLines('▸ 3. sortól:\nEllenőrző kód: x\n', '|', 'hu')).toEqual(['| ▸ 3. sortól:', '| Ellenőrző kód: x', '| \\{üres sor}'])
  })
})
