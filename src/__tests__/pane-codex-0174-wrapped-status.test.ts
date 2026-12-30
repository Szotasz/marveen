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
const capturedStatus = '• Working (1s • esc to interrupt)'
const composerRow = '› Ask Codex to do anything'

// Every pane below is derived from the real busy-120 capture by one literal
// substitution of its captured status row (or of the composer row). They are
// SYNTHETIC variants of that capture, not new real captures.
const busy = fixture('busy-120.txt')
if (!busy.includes(capturedStatus) || !busy.includes(composerRow)) throw new Error('busy-120.txt shape changed')

const withStatus = (status: string, base = busy) => {
  if (!base.includes(capturedStatus)) throw new Error('status row missing from base capture')
  return base.replace(capturedStatus, status)
}
const withParkedPaste = (pane: string) => pane.replace(composerRow, '› [Pasted text #7]\n  continuation row of the paste')

const expectBusy = (pane: string) => {
  expect(detectPaneState(pane)).toBe('busy')
  expect(isReadyForPrompt(pane)).toBe(false)
  expect(paneTurnInFlight(pane)).toBe(true)
}
const expectIdle = (pane: string) => {
  expect(detectPaneState(pane)).toBe('idle')
  expect(isReadyForPrompt(pane)).toBe(true)
  expect(paneTurnInFlight(pane)).toBe(false)
}

// Author controls: four measured status-row shapes that each read idle/ready.
const wrappedDetail = '• Working (12s • esc to interrupt)\n  └ A man a plan a canal\n    panama'
const wrappedDetailWithOwnEllipsis = '• Working (12s • esc to interrupt)\n  └ …\n  └ A man a plan a canal\n    panama'
const parenthesizedHeader = '• Inspecting config (TOML) (12s • esc to interrupt)'
const clippedHeader = '• Investigating why the pane classifier reads the relay agent as idle during a long reasoning st…'

describe('Codex status widget: wrapped details, parenthesized headers, clipped headers (SYNTHETIC variants of busy-120)', () => {
  it.each([
    ['wrapped detail row', wrappedDetail],
    ['wrapped detail row under a └ … row', wrappedDetailWithOwnEllipsis],
    ['header with parentheses', parenthesizedHeader],
    ['header clipped to an ellipsis', clippedHeader],
  ])('SYNTHETIC author control: %s reads busy, not ready, in flight', (_label, status) => {
    expectBusy(withStatus(status))
  })

  it.each([
    '• Inspecting config (TOML) (12s • esc to interrupt)',
    '◦ Inspecting config (TOML, nested (deep)) (1h 2m 3s • esc to interrupt)',
    'Inspecting config (TOML) (12s • esc to interrupt)',
    'Inspecting config (a (b) c) (1h 2m 3s) · 2 background terminals running',
  ])('SYNTHETIC parenthesized header %j reads busy', status => {
    expectBusy(withStatus(status))
  })

  it.each([
    clippedHeader,
    '◦ Investigating why the pane classifier reads the relay agent as idle during a long reasoning st…',
    '• Thinking (12s • esc to int…',
    '• Inspecting config (TOML) (12s • esc',
  ])('SYNTHETIC clipped header %j reads busy', status => {
    expectBusy(withStatus(status))
  })

  it('SYNTHETIC exactly three physical detail rows read busy', () => {
    const three = withStatus(['• Running tests (12s • esc to interrupt)', '  └ npm test', '  └ vitest run', '  └ 3 files'].join('\n'))
    expectBusy(three)
    const wrappedThree = withStatus(['Running tests (12s)', '  └ A man a plan a canal', '    panama', '  └ vitest run'].join('\n'))
    expectBusy(wrappedThree)
    const paddedThree = withStatus(['Running tests (12s)', '', '  └ npm test', '', '    continuation', '  └ vitest run', '', ''].join('\n'))
    expectBusy(paddedThree)
  })

  it('SYNTHETIC overflow with a wrapped continuation stays busy and blocks parked-paste recovery', () => {
    const overflow = withStatus(['Running tests (12s)', '  └ npm test', '  └ vitest run', '  └ 3 files', '    fourth physical row'].join('\n'))
    expectBusy(overflow)
    expectBusy(withParkedPaste(overflow))
    // Many wrapped continuations under one marker are still one block.
    const many = withStatus(['Running tests (12s)', '  └ A man a plan', '    a canal', '    panama', '    again'].join('\n'))
    expectBusy(many)
    // Overflow is busy whatever sits above it: a fourth detail row is never
    // permission to deliver a prompt.
    const unlabelled = withStatus('ordinary line above the block\n└ npm test\n└ vitest run\n└ 3 files\n    wrapped tail')
    expectBusy(unlabelled)
    expectBusy(withParkedPaste(unlabelled))
  })

  it('SYNTHETIC a terminal-padded ellipsis status row reads busy', () => {
    expectBusy(withStatus('            • Investigating why a pane is still running…'))
  })

  it('SYNTHETIC a plain fourth row above exactly three detail rows is not overflow and breaks adjacency', () => {
    expectIdle(withStatus('ordinary completed output\n  └ first\n  └ second\n  └ third'))
  })

  // Residual rows that the balanced-parenthesis header grammar and the
  // details-only ellipsis rule each used to read as idle/ready.
  const deepHeader = '• Inspecting config (a (b (c))) (12s)'
  const unfinishedHeader = '• Inspecting config (TOML (12s)'
  const clippedAboveDetail = [clippedHeader, '  └ npm test'].join('\n')
  const deepUnfinishedHeader = '• Inspecting config (a (b (c) (12s • esc to interrupt)'
  const markerWrapMarker = ['• Working (12s • esc to interrupt)', '  └ A man a plan a canal', '    panama', '  └ vitest run'].join('\n')
  const markerWrapMarkerWrap = ['• Working (12s • esc to interrupt)', '  └ A man a plan a canal', '    panama', '  └ A man a plan', '    panama'].join('\n')
  const fourContinuations = ['• Working (12s • esc to interrupt)', '    one', '    two', '    three', '    four'].join('\n')
  const clippedAboveWrappedDetail = [clippedHeader, '  └ A man a plan a canal', '    panama'].join('\n')

  it('SYNTHETIC header parentheses are text, not a grammar: arbitrary depth and unmatched', () => {
    for (const status of [
      deepHeader,
      deepUnfinishedHeader,
      unfinishedHeader,
      '◦ Inspecting config (a (b (c (d (e))))) (1h 2m 3s • esc to interrupt)',
      'Inspecting config ((TOML) (12s)',
      'Inspecting config ()TOML)( (1h 2m 3s) · 2 background terminals running',
      '• Working (1s',
      '• Working ) 1 (12s • esc to interrupt)',
    ]) {
      expectBusy(withStatus(status))
      const parked = withParkedPaste(withStatus(status))
      expectBusy(parked)
      expect(shouldRetrySubmit(parked, 'pasted text')).toBe(false)
      expect(parkedPasteSignature(parked)).toBeNull()
    }
  })

  it('SYNTHETIC a glyph-led clipped header above a valid detail block is busy', () => {
    for (const status of [
      clippedAboveDetail,
      clippedAboveWrappedDetail,
      [clippedHeader, '  └ npm test', '  └ vitest run'].join('\n'),
      [clippedHeader, '  └ npm test', '    panama', '  └ vitest run'].join('\n'),
      [clippedHeader, '  └ npm test', '    panama', '    panama'].join('\n'),
      ['◦ Investigating why the pane classifier reads the relay as idle…', '  └ npm test', '    wrapped', '  └ done'].join('\n'),
      // A fourth detail row is an unclassified block: never idle either way.
      [clippedHeader, '  └ npm test', '  └ vitest run', '  └ a', '  └ b'].join('\n'),
    ]) {
      expectBusy(withStatus(status))
      const parked = withParkedPaste(withStatus(status))
      expectBusy(parked)
      expect(shouldRetrySubmit(parked, 'pasted text')).toBe(false)
      expect(parkedPasteSignature(parked)).toBeNull()
    }
  })

  it('SYNTHETIC detail inspection is bounded at three rows plus an overflow check', () => {
    // marker + wrap + marker is exactly three physical rows.
    expectBusy(withStatus(markerWrapMarker))
    // marker + wrap + marker + wrap is four rows: conservatively busy, even
    // though the last wrap's marker lies just above the three-row bound.
    expectBusy(withStatus(markerWrapMarkerWrap))
    // Four continuation-shaped rows with a real marker above the bound: busy
    // without scanning up to find that marker.
    expectBusy(withStatus(fourContinuations))
    expectBusy(withStatus(['Running tests (12s)', '  └ npm test', '  └ vitest run', '  └ 3 files'].join('\n')))
    for (const status of [markerWrapMarker, markerWrapMarkerWrap, fourContinuations]) {
      const parked = withParkedPaste(withStatus(status))
      expectBusy(parked)
      expect(shouldRetrySubmit(parked, 'pasted text')).toBe(false)
      expect(parkedPasteSignature(parked)).toBeNull()
    }
  })

  it('SYNTHETIC parked paste under a wrapped status gets no recovery Enter; an idle pasted fixture recovers', () => {
    for (const status of [
      wrappedDetail, wrappedDetailWithOwnEllipsis, parenthesizedHeader, clippedHeader,
      deepHeader, unfinishedHeader, deepUnfinishedHeader, clippedAboveDetail,
    ]) {
      const pane = withParkedPaste(withStatus(status))
      expectBusy(pane)
      expect(shouldRetrySubmit(pane, 'pasted text')).toBe(false)
      expect(parkedPasteSignature(pane)).toBeNull()
    }
    const idlePaste = withParkedPaste(fixture('idle-120.txt'))
    // The parked paste itself keeps the pane busy; no status row is anchored.
    expect(detectPaneState(idlePaste)).not.toBe('unknown')
    expect(parkedPasteSignature(idlePaste)).toBe('› [Pasted text #7] continuation row of the paste')
    expect(shouldRetrySubmit(idlePaste, 'pasted text')).toBe(true)
  })
})

describe('Codex status widget: SYNTHETIC negative controls for wrapped and clipped rows', () => {
  it('a four-space ordinary output row with NO preceding └ marker breaks adjacency', () => {
    for (const rows of [
      ['• Working (12s • esc to interrupt)', '    ordinary output row'],
      ['• Working (12s • esc to interrupt)', '    another ordinary row', '    ordinary output row'],
      ['• Working (12s • esc to interrupt)', '    ordinary output row', '    another ordinary row', '    a third ordinary row'],
    ]) {
      expectIdle(withStatus(rows.join('\n')))
      expect(shouldRetrySubmit(withParkedPaste(withStatus(rows.join('\n'))), 'pasted text')).toBe(true)
    }
  })

  it('a wrapped fragment with no marker is not a status', () => {
    for (const rows of [
      ['• Working (12s • esc to', '    interrupt)'],
      ['◦ Running tests (1h', '    2m 3s)'],
      ['• Investigating why the pane classifier reads the relay', '    agent as idle during a long reasoning st…'],
    ]) {
      expectIdle(withStatus(rows.join('\n')))
    }
  })

  it('quoted bullets or clipped headers outside the current composer block are not anchored status', () => {
    expectIdle(withStatus('The log said: • Investigating why the pane classifier reads the relay agent as idle st…'))
    expectIdle(withStatus('> • Investigating why the pane classifier reads the relay agent as idle st…'))
    expectIdle(withStatus('The log said: • Working (12s • esc to interrupt)'))
    const idle = fixture('idle-120.txt')
    // History: the READY turn's own rows separate these from the composer.
    const quoted = idle.replace('• READY', `• Investigating why the pane classifier reads the relay agent as idle st…\n\n• The log said: • Working (12s • esc to interrupt)\n\n• READY`)
    expectIdle(quoted)
  })

  it('a plain non-detail row between a clipped header and the composer breaks adjacency', () => {
    for (const rows of [
      [clippedHeader, 'ordinary output line'],
      [clippedHeader, 'ordinary output line', '  └ npm test'],
      [clippedHeader, '    panama'],
      ['The log said: ' + clippedHeader, '  └ npm test'],
      ['> ' + clippedHeader, '  └ npm test'],
      ['• Working (12s • esc to interrupt)', 'ordinary output line', '    panama'],
      // Three plain rows stop the walk at the bound; the header above them is
      // not what sits at the composer, so adjacency is still broken.
      ['• Working (12s • esc to interrupt)', '    panama', '    panama', '    panama'],
    ]) {
      expectIdle(withStatus(rows.join('\n')))
    }
  })

  it.each([
    '• Working (12s • esc to\n    interrupt)',
    '• Running tests (1h\n    2m 3s • esc to interrupt)',
  ])('still never joins split timer fragments: %j', status => {
    expectIdle(withStatus(status))
  })
})
