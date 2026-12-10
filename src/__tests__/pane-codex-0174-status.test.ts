import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  detectPaneState,
  isReadyForPrompt,
  paneTurnInFlight,
  parkedPasteSignature,
  shouldRetrySubmit,
} from '../pane-state.js'

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'codex-0174-footer', name), 'utf8')
const footer = '  ← for agents · ? for shortcuts'
const capturedStatus = '• Working (1s • esc to interrupt)'
const composerRow = '› Ask Codex to do anything'

// Every pane below is derived from the real busy-120 capture by substituting
// rows. They are SYNTHETIC variants of that capture, not new real captures.
const busy = fixture('busy-120.txt')
if (!busy.includes(capturedStatus) || !busy.includes(composerRow)) throw new Error('busy-120.txt shape changed')

const withStatus = (status: string, base = busy) => base.replace(capturedStatus, status)
const withParkedDraft = (pane: string, rows: string[]) => pane.replace(composerRow, rows.join('\n'))

const parkedRows = ['› Pending draft', '  second line of the draft', '  third line of the draft']
const pasteRows = ['› [Pasted text #7]', '  continuation row of the paste']

const expectBusy = (pane: string) => {
  expect(detectPaneState(pane)).toBe('busy')
  expect(isReadyForPrompt(pane)).toBe(false)
  expect(paneTurnInFlight(pane)).toBe(true)
}

describe('Codex 0.174.0 status widget above the composer (SYNTHETIC variants of busy-120)', () => {
  it('real controls: captured working screen busy, captured idle screens ready', () => {
    expectBusy(busy)
    for (const width of [120, 80, 60, 40]) {
      const pane = fixture(`idle-${width}.txt`)
      expect(detectPaneState(pane)).toBe('idle')
      expect(isReadyForPrompt(pane)).toBe(true)
      expect(paneTurnInFlight(pane)).toBe(false)
    }
  })

  it.each([
    ['background-terminal suffix', '• Working (1s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close'],
    ['custom header', '• Running tests (1s • esc to interrupt)'],
    ['blinking hollow glyph', '◦ Working (1s • esc to interrupt)'],
    ['no glyph (reduced motion)', 'Working (1s • esc to interrupt)'],
    ['timer without interrupt hint', '• Working (12s)'],
    ['hour timer without glyph', 'Working (1h 2m 3s)'],
    ['suffix without interrupt hint', '• Working (12s) · 2 background terminals running'],
    ['header + hollow glyph + hour timer + suffix', '◦ Compacting context (1h 3s) · esc to pause'],
    ['glyphless custom header + hour timer + suffix', 'Running tests (1h 2m 3s) · 5 of 12 passed · 1 background terminal running · /ps to view'],
    ['header with dots and digits', '• Running src/a.test.ts (3m 4s • esc to interrupt)'],
  ])('SYNTHETIC %s reads busy, not ready, turn in flight', (_label, status) => {
    expectBusy(withStatus(status))
  })

  it('SYNTHETIC ANSI-coloured glyph, timer and suffix read busy', () => {
    const ansi = '\x1b[32m•\x1b[0m \x1b[1mWorking\x1b[22m (\x1b[36m1m\x1b[0m \x1b[2m20s\x1b[22m • esc to interrupt) \x1b[2m· 1 background terminal running\x1b[0m'
    expectBusy(withStatus(ansi))
  })

  it('SYNTHETIC blank rows between the status and the composer, and a longer blank tail', () => {
    expectBusy(withStatus(`• Running tests (1s • esc to interrupt)\n\n`))
    expectBusy(`${withStatus('Running tests (12s)')}\n\n\n`)
  })

  it('SYNTHETIC supports up to three └-led detail rows under the status', () => {
    expectBusy(withStatus(['• Running tests (1s • esc to interrupt)', '└ npm test', '└ vitest run', '', '└ 3 files'].join('\n')))
    // Budget spent and a fourth detail row still adjacent: an unclassified
    // status block. Never idle, and a parked paste gets no recovery Enter.
    const fourth = withStatus('Running tests (12s)\n└ npm test\n└ vitest run\n└ 3 files\n└ fourth row')
    expectBusy(fourth)
    expect(isReadyForPrompt(fourth)).toBe(false)
    const fourthPaste = withParkedDraft(fourth, pasteRows)
    expectBusy(fourthPaste)
    expect(shouldRetrySubmit(fourthPaste, 'pasted text')).toBe(false)
    expect(parkedPasteSignature(fourthPaste)).toBeNull()
    // Control: the refusal comes from the fourth detail row, not the parked
    // paste itself -- under the idle capture the same paste still recovers.
    expect(shouldRetrySubmit(withParkedDraft(fixture('idle-120.txt'), pasteRows), 'pasted text')).toBe(true)
    // A detail row without a status above it is not a status.
    expect(detectPaneState(withStatus('└ npm test'))).toBe('idle')
  })

  it.each([
    '• Running tests (1m',
    '◦ Compacting context (1h 2',
    '• Working (12s • esc to',
    '• Working (',
    '• Working (1m',
  ])('SYNTHETIC clipped leading-glyph timer %j is neither idle nor ready', status => {
    expect(detectPaneState(withStatus(status))).not.toBe('idle')
    expect(isReadyForPrompt(withStatus(status))).toBe(false)
    expect(detectPaneState(withStatus(status))).toBe('busy')
  })

  it('SYNTHETIC parked multiline draft under a real status gets no recovery Enter', () => {
    const parkedBusy = withParkedDraft(withStatus('• Running tests (1h 2m 3s)'), parkedRows)
    expectBusy(parkedBusy)
    expect(shouldRetrySubmit(parkedBusy, 'Pending draft')).toBe(false)
    // Same parked draft without a live turn stays recoverable.
    const parkedIdle = withParkedDraft(fixture('idle-120.txt'), parkedRows)
    expect(detectPaneState(parkedIdle)).not.toBe('busy')
    // Control: a multi-row parked draft is not a retry candidate either way.
    expect(shouldRetrySubmit(parkedIdle, 'Pending draft')).toBe(false)
  })

  it('SYNTHETIC parked paste placeholder under a real status gets no recovery Enter', () => {
    const pasteBusy = withParkedDraft(withStatus('Working (1h 2m 3s) · 1 background terminal running'), pasteRows)
    expectBusy(pasteBusy)
    expect(shouldRetrySubmit(pasteBusy, 'pasted text')).toBe(false)
    expect(parkedPasteSignature(pasteBusy)).toBeNull()
    const pasteIdle = withParkedDraft(fixture('idle-120.txt'), pasteRows)
    expect(parkedPasteSignature(pasteIdle)).toBe('› [Pasted text #7] continuation row of the paste')
    expect(shouldRetrySubmit(pasteIdle, 'pasted text')).toBe(true)
  })
})

describe('Codex status position contract: SYNTHETIC negative controls', () => {
  it('does not join a status across ordinary output above the composer', () => {
    const pane = withStatus(['• Working (1s • esc to interrupt)', 'ordinary output line', 'another output line'].join('\n'))
    expect(detectPaneState(pane)).toBe('idle')
    expect(isReadyForPrompt(pane)).toBe(true)
  })

  it('does not read an unrelated last assistant paragraph as a status', () => {
    for (const rows of [
      ['• READY', '  Worked for 3s'],
      ['• The build finished', '  after 4s'],
    ]) {
      const pane = fixture('idle-120.txt').replace('• READY\n\n  Worked for 3s · 23:24\n', `${rows.join('\n')}\n`)
      expect(detectPaneState(pane)).toBe('idle')
      expect(isReadyForPrompt(pane)).toBe(true)
    }
  })

  it('does not read a quoted bullet next to the composer as a live status', () => {
    const pane = withStatus('The log said: • Working (1s • esc to interrupt)')
    expect(detectPaneState(pane)).toBe('idle')
    expect(isReadyForPrompt(pane)).toBe(true)
  })

  it('leaves a Claude footer and ❯ composer with a Codex-style glyph and timer alone', () => {
    const pane = withStatus('• Custom header (1h 2m 3s)')
      .replace(composerRow, '❯ ')
      .replace(footer, '  ⏵⏵ bypass permissions on (shift+tab to cycle)')
    expect(detectPaneState(pane)).toBe('idle')
    expect(isReadyForPrompt(pane)).toBe(true)
    expect(paneTurnInFlight(pane)).toBe(false)
  })

  it.each([
    '• Working (1m\n16s • esc to interrupt)',
    '• Running tests (1h\n2m 3s • esc to interrupt)',
    '• Working \n(1s • esc to interrupt)',
  ])('never joins split timer fragments: %j', status => {
    const pane = withStatus(status)
    expect(detectPaneState(pane)).not.toBe('busy')
    expect(isReadyForPrompt(pane)).toBe(true)
  })

  it('ignores a stale status separated from the composer by a completed turn', () => {
    // The status sits inside the twelve-line window but is history: the READY
    // turn's own rows lie between it and the composer.
    const stale = fixture('idle-120.txt').replace('\n\n• Reply', `\n\n• Working (1s • esc to interrupt)\n\n• Reply`)
    expect(detectPaneState(stale)).toBe('idle')
    expect(isReadyForPrompt(stale)).toBe(true)
  })
})
