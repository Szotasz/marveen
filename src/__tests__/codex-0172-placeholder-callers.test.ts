import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// #3490: Codex 0.172 draws its empty composer without rules and paints the
// placeholder dim. A plain capture reads that placeholder as typed text, so
// every caller that classifies a plain capture would see 'typing' on an idle
// Codex pane. The delivery readiness check already re-read the pane
// dim-stripped; these three callers did not:
//   - waitForPaneIdle, the idle gate of sendPromptToSession (with onBusyTimeout
//     'abort' the restart wake was not sent at all),
//   - the scheduled-task watchdog sweep (schedule-runner-worksource-fire.test.ts),
//   - the dashboard activity label (activityState and its route).
// They now go through paneStateConsideringCodexGhost, which re-reads only a
// Codex composer that reads 'typing', and never turns a failed re-read into idle.
// The panes below are the real captures in fixtures/codex-0172-composer.

const FIXTURES = join(__dirname, 'fixtures', 'codex-0172-composer')
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8')

// capturePane itself captures with -e and strips the colour, so the mock serves
// the colour capture to every capture-pane call; a re-read is a second capture.
const harness = vi.hoisted(() => ({
  colour: '',
  calls: [] as string[][],
}))
vi.mock('node:child_process', async original => {
  const { execFileFromSync } = await import('./helpers/exec-file-from-sync.js')
  const mocked = {
    ...await original<typeof import('node:child_process')>(),
    execFileSync: vi.fn((_file: string, args: string[] = []) => {
      harness.calls.push([...args])
      if (args.includes('capture-pane')) return harness.colour
      return ''
    }),
  }
  return { ...mocked, execFile: execFileFromSync(mocked.execFileSync) }
})
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(), notifyTelegram: vi.fn() }))

const { detectPaneState, paneStateConsideringCodexGhost, stripGhostSuggestion } = await import('../pane-state.js')
const { waitForPaneIdle, sendPromptToSession } = await import('../web/agent-process.js')
const { activityState } = await import('../web/pane-liveness.js')

const EMPTY = { plain: fixture('empty-120.txt'), colour: fixture('empty-120.ansi.txt') }
const TYPED = { plain: fixture('typed-120.txt'), colour: fixture('typed-120.ansi.txt') }
const SAME = { plain: fixture('same-120.txt'), colour: fixture('same-120.ansi.txt') }

// A Claude Code pane with real text parked in its framed input box (the shape
// pane-state.test.ts proves 'typing').
const SEP = '─'.repeat(72)
const CLAUDE_TYPING = [
  '', SEP,
  '❯ please re-run the merge once CI is green',
  SEP,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n')

const captures = () => harness.calls.filter(a => a.includes('capture-pane')).length
const keystrokes = () => harness.calls.filter(a => a.includes('send-keys'))
const show = (pane: { colour: string }) => {
  harness.colour = pane.colour
}

beforeEach(() => {
  harness.calls.length = 0
})

describe('paneStateConsideringCodexGhost', () => {
  it('the real empty composer reads typing plain, and idle after the dim-stripped re-read', () => {
    expect(detectPaneState(EMPTY.plain)).toBe('typing')
    const reader = vi.fn(() => stripGhostSuggestion(EMPTY.colour))
    expect(paneStateConsideringCodexGhost(EMPTY.plain, reader)).toBe('idle')
    expect(reader).toHaveBeenCalledTimes(1)
  })

  it('real typed text is never idle, and neither are the placeholder words typed for real', () => {
    // Typing hides the Codex hint row, so these read 'unknown' (as on the PR
    // head before this change) and the helper does not re-read them.
    for (const pane of [TYPED, SAME]) {
      const reader = vi.fn(() => stripGhostSuggestion(pane.colour))
      expect(detectPaneState(pane.plain)).toBe('unknown')
      expect(paneStateConsideringCodexGhost(pane.plain, reader)).toBe('unknown')
      expect(reader).not.toHaveBeenCalled()
    }
  })

  it('a re-read that fails, throws or still shows text keeps typing, never idle', () => {
    expect(paneStateConsideringCodexGhost(EMPTY.plain, () => null)).toBe('typing')
    expect(paneStateConsideringCodexGhost(EMPTY.plain, () => { throw new Error('tmux timed out') })).toBe('typing')
    // The re-read shows the composer row holding normal-intensity text.
    const stillTyped = stripGhostSuggestion(EMPTY.colour).replace(/› .*/, '› please summarise the report')
    expect(paneStateConsideringCodexGhost(EMPTY.plain, () => stillTyped)).toBe('typing')
  })

  it('a Claude pane never pays the re-read, whatever it reads', () => {
    expect(detectPaneState(CLAUDE_TYPING)).toBe('typing')
    const reader = vi.fn(() => null)
    expect(paneStateConsideringCodexGhost(CLAUDE_TYPING, reader)).toBe('typing')
    expect(reader).not.toHaveBeenCalled()
  })
})

describe('waitForPaneIdle, the idle gate of every prompt delivery', () => {
  it('the real empty Codex composer is idle at once: one capture plus the re-read', async () => {
    show(EMPTY)
    expect(await waitForPaneIdle('agent-pilot', null, 0)).toBe(true)
    expect(captures()).toBe(2)
  })

  it('real typed text is not idle, for the whole budget', async () => {
    show(TYPED)
    expect(await waitForPaneIdle('agent-pilot', null, 700)).toBe(false)
  })

  it('a Claude pane with parked text is not idle and costs no extra capture', async () => {
    show({ colour: CLAUDE_TYPING })
    expect(await waitForPaneIdle('agent-pilot', null, 0)).toBe(false)
    expect(captures()).toBe(1)
  })
})

describe("the restart wake: sendPromptToSession with onBusyTimeout 'abort'", () => {
  const WAKE = { waitForIdle: true, onBusyTimeout: 'abort' as const, idleTimeoutMs: 700 }

  it('the restart wake asks for exactly this idle gate', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'restart-wake.ts'), 'utf8')
    expect(src).toContain("{ waitForIdle: true, onBusyTimeout: 'abort' }")
  })

  it('goes out to an empty Codex composer showing its placeholder', async () => {
    show(EMPTY)
    const outcome = await sendPromptToSession('agent-pilot', 'RESTART-WAKE test', null, WAKE)
    expect(outcome).not.toBe('aborted-busy')
    expect(keystrokes().length).toBeGreaterThan(0)
  })

  it('does not go out over real typed text: nothing is typed', async () => {
    show(TYPED)
    expect(await sendPromptToSession('agent-pilot', 'RESTART-WAKE test', null, WAKE)).toBe('aborted-busy')
    expect(keystrokes()).toHaveLength(0)
  })
})

describe('the dashboard activity label', () => {
  const label = (pane: { plain: string; colour: string }, reread: boolean) =>
    activityState({
      running: true,
      pane: pane.plain,
      paneCommand: 'codex',
      readDimStripped: reread ? () => stripGhostSuggestion(pane.colour) : undefined,
    })

  it('an idle Codex 0.172 agent is idle, not working', () => {
    expect(label(EMPTY, true)).toBe('idle')
  })

  it('real typed text is not idle', () => {
    // 'unknown', the label the PR head gave this capture before this change.
    expect(label(TYPED, true)).toBe('unknown')
  })

  it('without the re-read (a remote agent) the placeholder still reads working', () => {
    expect(label(EMPTY, false)).toBe('working')
  })

  it('both route sites hand a local agent its session for the re-read, and the label passes it on', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'routes', 'agents.ts'), 'utf8')
    const body = src.slice(src.indexOf('function paneActivityLabel('), src.indexOf('function paneActivityLabel(') + 400)
    expect(body).toContain('readDimStripped: session ? () => captureParkedInputView(session) : undefined')
    expect(src).toContain("'unreachable' : paneActivityLabel(running, pane, paneCommand, host ? null : agentSessionName(name))")
    expect(src).toContain("paneActivityLabel(running, pane, paneCommand, session)")
    expect(src).toContain('signalsFor(name, false, running, pane, runState, paneCommand, host ? null : agentSessionName(name))')
  })
})
