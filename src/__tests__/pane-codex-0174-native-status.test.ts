import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectPaneState, isReadyForPrompt, paneTurnInFlight } from '../pane-state.js'

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'codex-0174-footer', name), 'utf8')

// A REAL Codex 0.174.0 capture: custom status header, clipped background
// summary, one detail row, and a warning beside the idle hint.
const backgroundStatus = '• Waiting for background terminal (13s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to clo…'
const composerRow = '› Ask Codex to do anything'
const native = fixture('busy-background-120.txt')
if (!native.includes(backgroundStatus) || !native.includes(composerRow)) throw new Error('busy-background-120.txt shape changed')
if (native.includes('\t')) throw new Error('busy-background-120.txt shape changed')

// SYNTHETIC: the real capture with ONLY its status row indented.
const padStatus = (prefix: string, pane = native) => {
  return pane.replace(backgroundStatus, `${prefix}${backgroundStatus}`)
}
const withStatus = (status: string) => native.replace(backgroundStatus, status)

const expectBusy = (pane: string) => {
  expect(detectPaneState(pane)).toBe('busy')
  expect(isReadyForPrompt(pane)).toBe(false)
  expect(paneTurnInFlight(pane)).toBe(true)
}

describe('Codex 0.174.0 native status rows', () => {
  it('REAL busy-background-120 capture reads busy, not ready, turn in flight', () => {
    expectBusy(native)
  })

  it.each([
    ['two leading spaces', '  '],
    ['a leading TAB', '\t'],
  ])('SYNTHETIC: the real capture with ONLY the status row indented by %s reads busy', (_label, prefix) => {
    expectBusy(padStatus(prefix))
  })

  it('REAL controls: busy-120 busy, idle-120 idle and ready', () => {
    expectBusy(fixture('busy-120.txt'))
    const idle = fixture('idle-120.txt')
    expect(detectPaneState(idle)).toBe('idle')
    expect(isReadyForPrompt(idle)).toBe(true)
    expect(paneTurnInFlight(idle)).toBe(false)
  })

  it('a complete quoted status copied above the composer is not a live status', () => {
    for (const quoted of [
      'The log said: • Working (1s • esc to interrupt)',
      'The log said: • Waiting for background terminal (13s • esc to interrupt) · 1 background terminal running',
      '`• Working (1s • esc to interrupt)`',
    ]) {
      const pane = withStatus(quoted)
      // The hint row carries a warning; since #3490 that row is still the footer, so idle.
      expect(['idle', 'unknown']).toContain(detectPaneState(pane))
      expect(paneTurnInFlight(pane)).toBe(false)
    }
    // A quote beside the padding that was just removed stays a quote.
    const quote = 'The log said: • Working (1s • esc to interrupt)'
    for (const prefix of ['  ', '\t']) {
      const pane = withStatus(`${prefix}${quote}`)
      expect(['idle', 'unknown']).toContain(detectPaneState(pane))
      // A quote is no turn: with the warning-carrying footer recognised (#3490) the pane is ready.
      expect(isReadyForPrompt(pane)).toBe(true)
      expect(paneTurnInFlight(pane)).toBe(false)
    }
  })
})
