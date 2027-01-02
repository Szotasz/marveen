import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectPaneState, idleConsideringDimGhost, isReadyForPrompt, stripAllAnsi, stripGhostSuggestion } from '../pane-state.js'

// Issue #3490, Codex CLI 0.172 composer drawn WITHOUT rules: `›` row, status
// row, idle hint. The real captures are in fixtures/codex-0172-composer (see its
// README); the constructed panes below are synthetic variants of that shape
// (status row with a percentage, padding, multi-line draft, busy, missing
// composer), with the colour as captured: only the placeholder is dim (SGR 2).
const DIM = '\x1b[2m'
const RESET = '\x1b[0m'
const status = '  GPT-6.2-Sol default · Context 100% left · ~/project/agents/x'
const statusNoPercent = '  GPT-6.2-Sol default · ~/project/agents/x'
const hint = `  ${'\x1b[1m'}←${RESET} for agents · ${'\x1b[1m'}?${RESET} for shortcuts`
const turn = ['• READY', '  Worked for 3s • 23:24']
const colored = (composer: string[], statusRow: string, tail: string[] = [hint]) =>
  [...turn, '', ...composer, statusRow, ...tail, '', ''].join('\n')

// What the readiness check does (isSessionReadyForPrompt): the plain view, and
// when that says 'typing', the dim-stripped view of the coloured capture.
function ready(coloredPane: string): boolean {
  const plain = stripAllAnsi(coloredPane)
  return idleConsideringDimGhost(plain, detectPaneState(plain) === 'typing' ? stripGhostSuggestion(coloredPane) : null)
}

const statuses: Array<[string, string]> = [
  ['with the context percentage', status],
  ['without the context percentage', statusNoPercent],
]

describe('Codex 0.172 composer without rules (assumed shape, #3490)', () => {
  describe.each(statuses)('%s', (_name, statusRow) => {
    it('is ready with the dim placeholder', () => {
      const pane = colored([`› ${DIM}Ask Codex to do anything${RESET}`], statusRow)
      expect(detectPaneState(stripAllAnsi(pane))).toBe('typing') // plain alone cannot tell
      expect(ready(pane)).toBe(true)
    })

    it('is ready with an empty composer and no placeholder', () => {
      const pane = colored(['›'], statusRow)
      expect(detectPaneState(stripAllAnsi(pane))).toBe('idle')
      expect(ready(pane)).toBe(true)
    })

    it('is not ready with typed text', () => {
      const pane = colored(['› please summarise the report'], statusRow)
      expect(detectPaneState(stripAllAnsi(pane))).toBe('typing')
      expect(ready(pane)).toBe(false)
    })

    it('is not ready when the typed text is the placeholder sentence itself', () => {
      const pane = colored(['› Ask Codex to do anything'], statusRow)
      expect(ready(pane)).toBe(false)
    })

    it('is not ready with a multi-line draft whose first row is empty', () => {
      const pane = colored(['›', '  second line of the draft'], statusRow)
      expect(ready(pane)).toBe(false)
    })

    it('is not ready while a turn is running', () => {
      const pane = colored(['• Working (3s • esc to interrupt)', '', `› ${DIM}Ask Codex to do anything${RESET}`], statusRow)
      expect(detectPaneState(stripAllAnsi(pane))).toBe('busy')
      expect(ready(pane)).toBe(false)
    })

    it('is not ready when only the hint row is drawn, with no composer near it', () => {
      const pane = [...turn, 'a', 'b', 'c', 'd', hint, ''].join('\n')
      expect(detectPaneState(stripAllAnsi(pane))).toBe('unknown')
      expect(ready(pane)).toBe(false)
    })

    it('is not ready when the nearest `›` line is old output far above the hint', () => {
      const pane = [...turn, '› an old prompt', 'out 1', 'out 2', 'out 3', 'out 4', hint, ''].join('\n')
      expect(detectPaneState(stripAllAnsi(pane))).toBe('unknown')
      expect(ready(pane)).toBe(false)
    })

    it('is not ready when the top of the pane holds only the status and the hint', () => {
      const pane = [statusRow, hint, ''].join('\n')
      expect(detectPaneState(stripAllAnsi(pane))).toBe('unknown')
      expect(ready(pane)).toBe(false)
    })

    it('skips blank padding rows between the composer and the hint', () => {
      const pane = colored([`› ${DIM}Ask Codex to do anything${RESET}`, ''], statusRow, ['', hint])
      expect(ready(pane)).toBe(true)
      expect(ready(colored(['› please summarise', ''], statusRow, ['', hint]))).toBe(false)
    })

    it('reads the composer, not an older `›` line, under a rule in scrollback', () => {
      const pane = ['─'.repeat(40), '› an old prompt', '─'.repeat(40), ...turn, '', '› please summarise', statusRow, hint, ''].join('\n')
      expect(ready(pane)).toBe(false)
    })
  })
})

describe('Codex 0.172.0 real captures (#3490)', () => {
  const capture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'codex-0172-composer', name), 'utf-8')
  it('the colour capture strips to the plain capture', () => {
    for (const n of ['empty', 'typed', 'same']) expect(stripAllAnsi(capture(`${n}-120.ansi.txt`))).toBe(capture(`${n}-120.txt`))
  })
  it('is ready with the dim placeholder and the warning on the hint row', () => {
    expect(detectPaneState(capture('empty-120.txt'))).toBe('typing') // plain alone cannot tell
    expect(ready(capture('empty-120.ansi.txt'))).toBe(true)
  })
  it.each(['typed-120', 'same-120'])('%s is not ready', name => {
    expect(isReadyForPrompt(capture(`${name}.txt`))).toBe(false)
    expect(ready(capture(`${name}.ansi.txt`))).toBe(false)
  })
  it('does not take a sentence that runs on from the hint words as the footer', () => {
    const pane = colored([`› ${DIM}Ask Codex to do anything${RESET}`], status, ['  ← for agents · ? for shortcuts is what the footer says'])
    expect(ready(pane)).toBe(false)
  })
})

describe('the Codex 0.174 framed drawing keeps its reading (real captures)', () => {
  const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'codex-0174-footer', name), 'utf-8')
  it.each(['idle-120.txt', 'idle-80.txt', 'idle-60.txt', 'idle-40.txt'])('%s is ready', name => {
    expect(isReadyForPrompt(fixture(name))).toBe(true)
    expect(ready(fixture(name))).toBe(true)
  })
  it.each(['parked-120.txt', 'busy-120.txt'])('%s is not ready', name => {
    expect(ready(fixture(name))).toBe(false)
  })
})
