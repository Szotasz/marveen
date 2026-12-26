// UNLOCKSTUCKENTER1219 (B): the idle footer only says the TUI takes input, not
// that the input box is empty. With text parked in the box the /mcp sequence
// would type after it and submit both. A non-empty box now holds the unlock on
// the existing not-idle ladder: no send lane, no key, a retry every 15 s, and a
// logged abandon at the end of the ladder. Driven through the real
// schedulePluginUnlockAfterRespawn with fake timers and a fake tmux/ps/pgrep.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, execFileSync: vi.fn() }
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../platform.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../platform.js')>(),
  resolveFromPath: () => '/usr/bin/tmux',
}))
vi.mock('../web/session-send-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/session-send-lock.js')>()
  return { ...real, tryAcquireSessionSendLane: vi.fn(real.tryAcquireSessionSendLane) }
})

import { execFileSync } from 'node:child_process'
import { logger } from '../logger.js'
import { schedulePluginUnlockAfterRespawn, isUnlockSequenceInFlight } from '../web/channel-plugin-unlock.js'
import { tryAcquireSessionSendLane, __resetSessionSendLocks } from '../web/session-send-lock.js'

const SESSION = 'agent-parked'
const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const box = (text: string) => ['  plugin:telegram:telegram · ✘ failed', SEP, `❯ ${text}`, SEP, FOOTER].join('\n')
const EMPTY = box('')
const PARKED = box('half-written draft for the owner')
const DIM_GHOST = box('\x1b[2mTry refactor src/utils.ts to use the new API\x1b[22m')
const FULL = ['/mcp Enter', 'Up', 'Enter', 'Enter', 'Escape', 'Escape']
// Probe at 35 s, retries at 50 s and 65 s; the sequence itself takes ~11 s.
const FIRST_PROBE_MS = 35_000
const RETRY_MS = 15_000

const mocked = vi.mocked(execFileSync)
let keys: string[]
let pane: string

const logged = (level: 'info' | 'warn', text: string) =>
  vi.mocked(logger[level]).mock.calls.filter(c => String(c[1]).includes(text)).length

beforeEach(() => {
  vi.useFakeTimers()
  __resetSessionSendLocks()
  vi.mocked(logger.info).mockClear()
  vi.mocked(logger.warn).mockClear()
  vi.mocked(tryAcquireSessionSendLane).mockClear()
  keys = []
  pane = EMPTY
  mocked.mockReset()
  mocked.mockImplementation(((file: string, args: readonly string[] = []) => {
    if (file === '/usr/bin/pgrep') throw Object.assign(new Error('no match'), { status: 1 })
    if (args[0] === 'list-panes') return '4242\n'
    if (file === '/bin/ps') return '    1     0 init\n 4242     1 claude\n'
    if (args[0] === 'capture-pane') return pane
    if (args[0] === 'send-keys') {
      keys.push(args.slice(3).join(' '))
      return ''
    }
    throw new Error(`unexpected child process in test: ${file} ${args.join(' ')}`)
  }) as unknown as typeof execFileSync)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the unlock waits for an empty input box (UNLOCKSTUCKENTER1219 B)', () => {
  it('control: an empty box types the whole sequence', async () => {
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(FIRST_PROBE_MS + 11_000)
    expect(keys).toEqual(FULL)
  })

  it('control: a dim placeholder in the box is not parked text', async () => {
    pane = DIM_GHOST
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(FIRST_PROBE_MS + 11_000)
    expect(keys[0]).toBe('/mcp Enter')
  })

  it('text parked for the whole ladder: zero keys, no lane, every probe and the abandon logged', async () => {
    pane = PARKED
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(FIRST_PROBE_MS + 2 * RETRY_MS + 30_000)
    expect(keys).toEqual([])
    expect(tryAcquireSessionSendLane).not.toHaveBeenCalled()
    expect(isUnlockSequenceInFlight(SESSION)).toBe(false)
    expect(logged('info', 'parked input in the box, retrying')).toBe(2)
    expect(logged('warn', 'parked input never cleared, abandoning')).toBe(1)
    // The ladder ends: nothing is scheduled after the abandon.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('the box empties within the ladder (the stuck-input pass cleared it): the unlock then starts', async () => {
    pane = PARKED
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(FIRST_PROBE_MS)
    expect(keys).toEqual([])
    expect(logged('info', 'parked input in the box, retrying')).toBe(1)
    pane = EMPTY
    await vi.advanceTimersByTimeAsync(RETRY_MS + 11_000)
    expect(keys).toEqual(FULL)
    expect(logged('warn', 'parked input never cleared, abandoning')).toBe(0)
  })

  it('the box empties only on the last retry: the unlock still starts', async () => {
    pane = PARKED
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(FIRST_PROBE_MS + RETRY_MS)
    expect(keys).toEqual([])
    pane = EMPTY
    await vi.advanceTimersByTimeAsync(RETRY_MS + 11_000)
    expect(keys).toEqual(FULL)
  })
})
