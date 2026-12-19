// UNLOCKASYNCSLEEP1218: the plugin-unlock keystroke sequence must not block the
// dashboard event loop.
//
// The settle waits between the /mcp keystrokes (~10.5 s in total) used to be a
// synchronous `/bin/sleep` child, which froze the whole dashboard for every
// unlock run (measured 2026-12-17: each unlock was followed by an event-loop-lag
// BLOCKED window, maxMs 10637-10737). Driven here through the real
// schedulePluginUnlockAfterRespawn with fake timers and a fake tmux/pgrep: no
// child process runs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, execFileSync: vi.fn() }
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../platform.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../platform.js')>(),
  resolveFromPath: () => '/usr/bin/tmux',
}))

import { execFileSync } from 'node:child_process'
import { schedulePluginUnlockAfterRespawn, isUnlockSequenceInFlight } from '../web/channel-plugin-unlock.js'
import { tryAcquireSessionSendLane, __resetSessionSendLocks } from '../web/session-send-lock.js'

const SESSION = 'agent-unlocktest'
const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
// Idle prompt; the /mcp list line makes the provider visible after /mcp opens,
// so the probe takes the full Up+Enter+Enter+Esc+Esc branch.
const PANE = ['  plugin:telegram:telegram · ✘ failed', SEP, '❯ ', SEP, FOOTER].join('\n')

const mocked = vi.mocked(execFileSync)
let keys: string[]
let sleepChildren: number

beforeEach(() => {
  vi.useFakeTimers()
  __resetSessionSendLocks()
  keys = []
  sleepChildren = 0
  mocked.mockReset()
  mocked.mockImplementation(((file: string, args: readonly string[] = []) => {
    if (file === '/bin/sleep') { sleepChildren++; return '' }
    if (file === '/usr/bin/pgrep') throw Object.assign(new Error('no match'), { status: 1 })
    if (args[0] === 'list-panes') return '4242\n'
    // UNLOCKPANEPID1217: the pane leader 4242 is claude itself (direct shape).
    if (file === '/bin/ps') return '    1     0 init\n 4242     1 claude\n'
    if (args[0] === 'capture-pane') return PANE
    if (args[0] === 'send-keys') { keys.push(args.slice(3).join(' ')); return '' }
    throw new Error(`unexpected child process in test: ${file} ${args.join(' ')}`)
  }) as unknown as typeof execFileSync)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('unlock settle waits are timers, not a blocking sleep (UNLOCKASYNCSLEEP1218)', () => {
  it('types the sequence across awaited timers and never runs a sleep child', async () => {
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    // Cold-start window, then the probe fires and types /mcp.
    await vi.advanceTimersByTimeAsync(35_000)
    expect(keys).toEqual(['/mcp Enter'])
    // The rest of the sequence is still pending on timers: the probe returned
    // to the event loop instead of sleeping through it.
    expect(isUnlockSequenceInFlight(SESSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(keys).toEqual(['/mcp Enter', 'Up', 'Enter', 'Enter', 'Escape', 'Escape'])
    expect(sleepChildren).toBe(0)
    expect(isUnlockSequenceInFlight(SESSION)).toBe(false)
  })

  it('holds the pane send lane for the whole sequence and releases it at the end', async () => {
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(35_000)
    // Mid-sequence: a delivery cannot take the lane.
    expect(tryAcquireSessionSendLane(SESSION, null)).toBeNull()
    await vi.advanceTimersByTimeAsync(11_000)
    const release = tryAcquireSessionSendLane(SESSION, null)
    expect(release).not.toBeNull()
    release!()
  })

  it('keeps the event loop free mid-sequence: an unrelated timer fires on time', async () => {
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(35_000)
    let fired = false
    setTimeout(() => { fired = true }, 100)
    await vi.advanceTimersByTimeAsync(100)
    expect(fired).toBe(true)
    // ...while the unlock is still between keystrokes.
    expect(keys.length).toBeLessThan(6)
    await vi.advanceTimersByTimeAsync(11_000)
  })

  it('releases the lane and the in-flight mark when a keystroke fails', async () => {
    let failNext = false
    const base = mocked.getMockImplementation()!
    mocked.mockImplementation(((file: string, args: readonly string[] = []) => {
      if (args[0] === 'send-keys' && args.includes('Up')) failNext = true
      if (failNext && args[0] === 'send-keys') throw new Error('tmux gone')
      return (base as (f: string, a: readonly string[]) => unknown)(file, args)
    }) as unknown as typeof execFileSync)
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(35_000 + 11_000)
    expect(isUnlockSequenceInFlight(SESSION)).toBe(false)
    const release = tryAcquireSessionSendLane(SESSION, null)
    expect(release).not.toBeNull()
    release!()
  })
})

describe('source pins', () => {
  const WEB = join(__dirname, '..', 'web')
  const unlock = readFileSync(join(WEB, 'channel-plugin-unlock.ts'), 'utf-8')
  const monitor = readFileSync(join(WEB, 'channel-monitor.ts'), 'utf-8')

  it('the unlock module never spawns a sleep child', () => {
    expect(unlock).not.toMatch(/execFileSync\(\s*'\/bin\/sleep'/)
  })

  it('the monitor menu pass skips a session whose unlock is in flight, before reading its menu state', () => {
    const loop = monitor.indexOf('for (const t of menuTargets)')
    expect(loop).toBeGreaterThan(0)
    const skip = monitor.indexOf('if (isUnlockSequenceInFlight(t.session)) continue', loop)
    const decide = monitor.indexOf('decidePaneErrorAlert(inMenu', loop)
    expect(skip).toBeGreaterThan(loop)
    expect(decide).toBeGreaterThan(skip)
  })
})
