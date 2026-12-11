import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectPaneState, idleConsideringDimGhost, isReadyForPrompt, stripAllAnsi, stripGhostSuggestion } from '../pane-state.js'

// Issue #3490, Codex CLI 0.172 composer drawn WITHOUT rules: `›` row, status
// row, idle hint. ASSUMED shapes, not captures: the rows come from the bug
// report, and the colour (only the placeholder dim, SGR 2) is read from the
// Codex 0.172.0 source (chat_composer.rs draws the placeholder `.dim()`; the
// key hints and secondary text are `.not_dim()`). Replace with real
// `capture-pane -e -p` captures once one exists.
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
