// GROMZOBRIDGEWIZARD1107 D1 follow-up (Dani 73072, Samu 73077): the route's own wiring of the main row's needsReauth.
// The helper (paneSignalsOf) is tested in gromzo-agents.test.ts; here: the route captures the MAIN channels
// session, runs the dashboard's reauth markers on it, and a failed capture (null) stays unknown. capturePane is a
// fake: no tmux is touched.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'

const captured: string[] = []
let pane: string | null = null
vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-process.js')>()),
  capturePane: (session: string) => { captured.push(session); return pane },
}))
vi.mock('../logger.js', () => {
  const noop = () => {}
  const l: Record<string, unknown> = { info: noop, warn: noop, error: noop, debug: noop, trace: noop, fatal: noop }
  l.child = () => l
  return { logger: l }
})

const { paneSignalsNow } = await import('../web/routes/gromzo.js')
const { MAIN_CHANNELS_SESSION } = await import('../web/main-agent.js')
const { agentSessionName } = await import('../web/agent-process.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { detectPaneState } = await import('../pane-state.js')

beforeEach(() => { captured.length = 0; pane = null })

// GAGENTAUTHHONESTY1218: every row, from the agent's own session (the main agent's is the channels session).
describe('the route wiring of a row\'s pane signals', () => {
  it('captures the main channels session for the main agent, the agent\'s own session for another', () => {
    pane = 'ready'
    paneSignalsNow(MAIN_AGENT_ID)
    paneSignalsNow('zara')
    expect(captured).toEqual([MAIN_CHANNELS_SESSION, agentSessionName('zara')])
  })
  it('no pane (no session, a failed capture) -> null, never "signed in"', () => {
    pane = null
    expect(paneSignalsNow(MAIN_AGENT_ID)).toBeNull()
    expect(paneSignalsNow('zara')).toBeNull()
  })
  it('the measured QA-VPS pane ("Not logged in") -> needs a sign-in; a normal prompt -> nothing', () => {
    pane = '❯ \n─────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)     Not logged in · Run /login'
    expect(paneSignalsNow(MAIN_AGENT_ID)).toMatchObject({ needsReauth: true, channelDown: false })
    pane = '❯ \n─────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'
    expect(paneSignalsNow(MAIN_AGENT_ID)).toMatchObject({ needsReauth: false, channelDown: false })
  })
  // The screens are pane-state.test.ts's own samples of each state.
  it('the main agent\'s row says what its session does, from the one capture; another agent\'s row does not', () => {
    const SEP = '─'.repeat(80)
    const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
    const screens: Array<[string, string, string]> = [
      ['busy', ['✢ Combobulating… (52s · ↓ 2.6k tokens · thinking some more)', '', SEP, '❯ ', SEP, `${FOOTER} · esc to interrupt`].join('\n'), 'working'],
      ['idle', ['', SEP, '❯ ', SEP, FOOTER].join('\n'), 'idle'],
      ['typing', ['', SEP, '❯ Valami amit a felhasznalo elkezdett geppelni, meg nem kuldte el', SEP, FOOTER].join('\n'), 'unknown'],
      ['error', [
        '  ⎿  API Error: 400 messages.55.content.19: `thinking` or `redacted_thinking` blocks in the latest assistant message',
        '      cannot be modified. These blocks must remain as they were in the original response.',
        '', '✻ Sauteed for 1s', '', SEP, '❯ ', SEP, FOOTER,
      ].join('\n'), 'unknown'],
      ['unknown', '', 'unknown'],
    ]
    for (const [state, screen, says] of screens) {
      expect(detectPaneState(screen), state).toBe(state)
      captured.length = 0
      pane = screen
      expect(paneSignalsNow(MAIN_AGENT_ID)?.mainPane, state).toBe(says)
      expect(captured, state).toEqual([MAIN_CHANNELS_SESSION])
      expect(paneSignalsNow('zara'), state).not.toHaveProperty('mainPane')
    }
  })
  it('the startup notices of the gz025r2 anna pane (Ábel) -> needs a sign-in, channel down', () => {
    pane = [
      '⚠ Remote managed settings failed to load (authentication rejected (401)) · no',
      '▎ --channels ignored (plugin:gromzo-channel@gromzo-local)',
      '▎ Channels are not currently available',
      '',
      '─────',
      '❯ ',
      '─────',
      '  ⏸ manual mode on · ? for shortcuts',
    ].join('\n')
    expect(paneSignalsNow('anna')).toEqual({ needsReauth: true, channelDown: true })
  })
  it('the default deps use it (source pin: the list row reads exactly this function)', () => {
    const src = readFileSync(new URL('../web/routes/gromzo.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/paneSignals: \(slug\) => paneSignalsNow\(slug\),/)
  })
  it('the default deps answer the main row\'s sign-in with the live reader (source pin)', () => {
    const src = readFileSync(new URL('../web/routes/gromzo.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/\n {2}mainLogin: \(\) => mainLoginNow\(\),\n/)
  })
})
