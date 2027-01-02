// PARKEDPASTELANE1220: the parked-paste recovery stays out of a pane while the /mcp
// unlock sequence types into it, and only then. Measured before the fix: with the
// in-flight flag up, recoverParkedPaste still sent its bare Enter, on the main
// session and on a local sub-agent alike, while the typed-box path (the
// UNLOCKSTUCKENTER1219 guard) sent nothing. Driven through the real
// startStuckInputWatcher sweep with fake timers and a fake tmux: no child process
// runs. The in-flight flag is forced for the sessions under test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  pane: '',
  keys: [] as Array<{ session: string; key: string }>,
  inflight: new Set<string>(),
  agents: ['pp'],
}))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const answer = (_file: string, args: readonly string[]): string => {
    if (args[0] === 'list-sessions') return h.agents.map(a => `agent-${a}`).join('\n') + '\n'
    if (args[0] === 'capture-pane') return h.pane
    if (args[0] === 'send-keys') {
      const t = args[args.indexOf('-t') + 1].replace(/^=/, '').replace(/:$/, '')
      h.keys.push({ session: t, key: args.slice(3).join(' ') })
    }
    return ''
  }
  return {
    ...real,
    execFileSync: vi.fn((file: string, args: readonly string[] = []) => answer(file, args)),
    execFile: vi.fn((file: string, args: readonly string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      const out = answer(file, args)
      setTimeout(() => cb(null, out, ''), 0)
      return { stdin: { end() {} }, killed: false }
    }),
  }
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../platform.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../platform.js')>(),
  resolveFromPath: () => '/usr/bin/tmux',
  makeLazyBinResolver: () => () => '/usr/bin/tmux',
}))
vi.mock('../notify.js', () => ({ alertIsRedirected: () => false, notifyChannel: vi.fn(async () => {}), notifyTelegram: vi.fn(async () => {}) }))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../web/agent-config.js')>(),
  listAgentNames: () => [...h.agents],
  readAgentRemoteHost: () => null,
}))
vi.mock('../web/channel-mcp-reconnect.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../web/channel-mcp-reconnect.js')>(),
  resolveAgentSession: (name: string) => `agent-${name}`,
}))
vi.mock('../web/fleet-freeze.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../web/fleet-freeze.js')>(),
  whileNotFrozen: (_name: string, fn: Function) => fn,
}))
vi.mock('../web/channel-plugin-unlock.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../web/channel-plugin-unlock.js')>(),
  isUnlockSequenceInFlight: (s: string) => h.inflight.has(s),
}))

import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import { parkedPasteSignature } from '../pane-state.js'

const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const PASTE = ['', SEP, '❯ [Pasted text #1 +42 lines]', SEP, FOOTER].join('\n')
// First sweep at 20 s, then every 15 s; the paste confirm window is 12 s.
const FIRST = 20_000
const EVERY = 15_000

// The watcher keeps its spell state at module level: load a fresh module per test.
let startStuckInputWatcher: typeof import('../web/stuck-input-watcher.js').startStuckInputWatcher
let timer: NodeJS.Timeout | null = null
beforeEach(async () => {
  vi.resetModules()
  ;({ startStuckInputWatcher } = await import('../web/stuck-input-watcher.js'))
  vi.useFakeTimers()
  h.keys.length = 0
  h.inflight.clear()
  h.pane = PASTE
})
afterEach(() => {
  if (timer) clearInterval(timer)
  vi.clearAllTimers()
  vi.useRealTimers()
})

it('the fixture is a parked paste placeholder', () => {
  expect(parkedPasteSignature(PASTE)).not.toBeNull()
})

for (const [label, session] of [['main session', MAIN_CHANNELS_SESSION], ['local sub-agent', 'agent-pp']] as const) {
  const enters = () => h.keys.filter(k => k.session === session && k.key === 'Enter').length

  describe(`parked paste recovery during the plugin unlock (${label})`, () => {
    it('sends no key while the sequence runs', async () => {
      h.inflight.add(session)
      timer = startStuckInputWatcher()
      await vi.advanceTimersByTimeAsync(FIRST + EVERY * 3 + 500)
      expect(h.keys.filter(k => k.session === session)).toEqual([])
    })

    it('sends the bare Enter once the sequence is over', async () => {
      h.inflight.add(session)
      timer = startStuckInputWatcher()
      await vi.advanceTimersByTimeAsync(FIRST + EVERY * 2 + 500)
      expect(enters()).toBe(0)
      h.inflight.delete(session)
      // One sweep to see the placeholder, the next one past the confirm window sends.
      await vi.advanceTimersByTimeAsync(EVERY * 2)
      expect(enters()).toBe(1)
    })

    it('without an unlock, the Enter goes on the first sweep past the confirm window', async () => {
      timer = startStuckInputWatcher()
      await vi.advanceTimersByTimeAsync(FIRST + EVERY + 500)
      expect(enters()).toBe(1)
    })
  })
}
