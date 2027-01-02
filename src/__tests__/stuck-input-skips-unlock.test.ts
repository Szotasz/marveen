// UNLOCKSTUCKENTER1219 (A): the stuck-input recovery stays out of a pane while the /mcp
// unlock sequence types into it, and only then. Measured before the fix: with the
// unlock's send lane held and a parked single-row text, the first recovery attempt
// still sent a bare Enter (the Enter path takes no lane), on a sub-agent and on the
// main session alike. Driven through the real schedulePluginUnlockAfterRespawn with
// fake timers and a fake tmux: no child process runs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ pane: '', keys: [] as string[] }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const answer = (file: string, args: readonly string[]): string => {
    if (file === '/usr/bin/pgrep') throw Object.assign(new Error('no match'), { status: 1 })
    if (args[0] === 'list-panes') return '4242\n'
    if (file === '/bin/ps') return '    1     0 init\n 4242     1 claude\n'
    if (args[0] === 'capture-pane') return h.pane
    if (args[0] === 'send-keys') { h.keys.push(args.slice(3).join(' ')); return '' }
    return ''
  }
  return {
    ...real,
    execFileSync: vi.fn((file: string, args: readonly string[] = []) => answer(file, args)),
    execFile: vi.fn((file: string, args: readonly string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      let out = ''
      let err: Error | null = null
      try { out = answer(file, args) } catch (e) { err = e as Error }
      setTimeout(() => cb(err, out, ''), 0)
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

import { schedulePluginUnlockAfterRespawn, isUnlockSequenceInFlight } from '../web/channel-plugin-unlock.js'
import { recoverStuckInputForSession } from '../web/channel-monitor.js'
import { stuckInputSignature } from '../pane-state.js'
import { __resetSessionSendLocks } from '../web/session-send-lock.js'

const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
// Idle prompt with the provider on screen, so the unlock takes its full branch.
const IDLE = ['  plugin:telegram:telegram · ✘ failed', SEP, '❯ ', SEP, FOOTER].join('\n')
const PARKED = ['', SEP, '❯ [Uzenet @samu-tol] szia', SEP, FOOTER].join('\n')
const T = { confirmMs: 1000, dedupMs: 1000, maxAttempts: 5 }

beforeEach(() => {
  vi.useFakeTimers()
  __resetSessionSendLocks()
  h.keys.length = 0
  h.pane = IDLE
})
afterEach(() => { vi.useRealTimers() })

// The recovery reads the pane through an async capture (a timer here), so let the fake clock run under it.
// 100 ms: far below the unlock's next settle (1.5 s or more), so no unlock key lands inside the window.
async function recover(session: string, prev: Parameters<typeof recoverStuckInputForSession>[1], allowPlainReinject: boolean) {
  const p = recoverStuckInputForSession(session, prev, T, allowPlainReinject)
  await vi.advanceTimersByTimeAsync(100)
  return p
}

for (const [label, session, allowPlainReinject] of [
  ['sub-agent', 'agent-unlocktest', true],
  ['main session', 'marveen-channels', false],
] as const) {
  describe(`stuck-input recovery during the plugin unlock (${label})`, () => {
    it('sends no key while the sequence runs, and keeps the spell as it was', async () => {
      schedulePluginUnlockAfterRespawn(session, 'telegram')
      await vi.advanceTimersByTimeAsync(35_000)
      expect(isUnlockSequenceInFlight(session)).toBe(true)
      expect(h.keys).toEqual(['/mcp Enter'])

      h.pane = PARKED
      const sig = stuckInputSignature(PARKED)
      expect(sig).not.toBeNull()
      const prev = { parkedSig: sig, firstSeenAt: Date.now() - 100_000, lastRecoverAt: null, attempts: 0 }
      const next = await recover(session, prev, allowPlainReinject)

      expect(h.keys).toEqual(['/mcp Enter'])
      expect(next).toEqual(prev)
      await vi.advanceTimersByTimeAsync(11_000)
    })

    it('runs again on the same session once the sequence is over', async () => {
      schedulePluginUnlockAfterRespawn(session, 'telegram')
      await vi.advanceTimersByTimeAsync(35_000 + 11_000)
      expect(isUnlockSequenceInFlight(session)).toBe(false)
      const unlockKeys = h.keys.length

      h.pane = PARKED
      const sig = stuckInputSignature(PARKED)
      const prev = { parkedSig: sig, firstSeenAt: Date.now() - 100_000, lastRecoverAt: null, attempts: 0 }
      const next = await recover(session, prev, allowPlainReinject)

      expect(h.keys.slice(unlockKeys)).toEqual(['Enter'])
      expect(next.attempts).toBe(1)
    })
  })
}
