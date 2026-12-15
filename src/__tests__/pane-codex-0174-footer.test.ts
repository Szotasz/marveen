import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectPaneState, isReadyForPrompt, liveFooterLine } from '../pane-state.js'

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'codex-0174-footer', name), 'utf8')
const footer = '  ← for agents · ? for shortcuts'
const separator = '─'.repeat(60)

describe('Codex 0.174.0 captured footer', () => {
  // Captured from the actual isolated CLI, after one tool-free READY turn.
  // The only fixture substitution is the disposable project path -> ~/project.
  it.each([120, 80, 60, 40])('accepts the real idle screen at %i columns', width => {
    const pane = fixture(`idle-${width}.txt`)
    expect(detectPaneState(pane)).toBe('idle')
    expect(isReadyForPrompt(pane)).toBe(true)
    expect(liveFooterLine(pane)).toBe(footer)
  })

  it('keeps the captured working screen busy despite its shortcuts hint', () => {
    const pane = fixture('busy-120.txt')
    expect(detectPaneState(pane)).toBe('busy')
    expect(isReadyForPrompt(pane)).toBe(false)
  })

  it('does not deliver into the captured parked draft, whose idle hint is hidden', () => {
    expect(isReadyForPrompt(fixture('parked-120.txt'))).toBe(false)
  })

  it('does not turn a quoted Working message into a live busy signal', () => {
    // Keep the quote outside the existing five-line generic interrupt window,
    // but inside the twelve-line status window whose new pattern is tested.
    const pane = (tail: string) => ['The log said: • Working (1s • esc to interrupt)', '', separator, '› ', separator, '  model info', tail].join('\n')
    expect(detectPaneState(pane('  ? for shortcuts'))).toBe('idle')
    expect(detectPaneState(pane(footer))).toBe('idle')
  })

  it('ignores a historical Working frame outside the live region', () => {
    const pane = ['• Working (1s • esc to interrupt)', ...Array(14).fill('history'), separator, '› ', separator, footer].join('\n')
    expect(detectPaneState(pane)).toBe('idle')
  })

  it.each([
    '• Working (\n1s • esc to interrupt)',
    '• Working (1m\n16s • esc to interrupt)',
    '• Working (1s •\nesc to interrupt)',
  ])('rejects split Working fragments: %s', status => {
    const pane = (tail: string) => [status, '', separator, '› ', separator, '  model info', tail].join('\n')
    expect(detectPaneState(pane('  ? for shortcuts'))).toBe('idle')
    expect(detectPaneState(pane(footer))).toBe('idle')
  })

  it.each([
    `The footer says: ${footer.trim()}`,
    `${footer} is what the log printed`,
    '  ← for agents',
    '  ← for agents · ? for shortcut',
  ])('does not accept quoted or partial footer text: %s', text => {
    expect(isReadyForPrompt(text)).toBe(false)
    expect(liveFooterLine(text)).toBeNull()
  })

  it('does not use a historical exact footer above the current permission card', () => {
    const pane = [footer, separator, 'Do you want to proceed?', '1. Yes', '2. No', 'Esc to cancel'].join('\n')
    expect(isReadyForPrompt(pane)).toBe(false)
    expect(liveFooterLine(pane)).toBeNull()
  })

  it('retains the old shortcuts and permission-mode footer shapes', () => {
    for (const tail of ['  ? for shortcuts', '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '  ⏸ manual mode on']) {
      expect(isReadyForPrompt([separator, '❯ ', separator, tail].join('\n'))).toBe(true)
    }
  })

  it('accepts the exact new footer in the last visible slot with blank tail rows', () => {
    // An empty composer above it: with none near the hint the pane is 'unknown' (#3490).
    expect(isReadyForPrompt(`›\n${footer}\n${'\n'.repeat(20)}`)).toBe(true)
  })
})
