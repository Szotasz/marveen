// ASYNCHARDRESTART1205: hardRestartMarveenChannels no longer holds the dashboard's event loop.
//
// Measured 2026-12-05 on a live install: the dashboard (same Node process as the HTTP server)
// froze ~5.7 s on every hard restart of the main channels session -- 71 of the 78 loop stalls
// over 3 s between 11-17 and 12-04 fell on "Hard restart: launchctl reload" -- and 131 s once,
// when the restart fell through to respawn-pane under memory pressure. The cause: launchctl
// unload, `sleep 2`, launchctl load, a 1 s sleep-poll of `tmux list-panes`, and the respawn-pane
// fallback all ran as execFileSync on the main thread.
//
// What is pinned here, driven through the real function (child_process is stubbed, so nothing
// reaches launchd or tmux):
//   (a) a timer fires while a restart's child process is still pending -- the loop is free;
//   (b) coalescing: calls made during a restart queue ONE trailing restart, which starts after the
//       running one finished and whose result they all share; no call during a run, no trailing;
//   (c) the fallback still runs: a reload with no effect falls through to respawn-pane;
//   (d) while a restart (or a running + trailing chain) is in flight, the cross-path grace
//       (lastMainRespawnAt) reads "now", and the scheduler hold is in flight without adding a settle
//       window on the launchd path -- across the hand-off between the two runs too;
//   (e) review F1: while a restart chain is in flight, createMainChannelsSession (the onboarding
//       launch's path for an absent session) starts no second channels.sh -- the chain's own
//       pane-gone fallback still can, and with nothing in flight the create path is unchanged;
//   (f) the other restart paths that can now run during a restart look at it first.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

type Call = { file: string; args: string[] }

const h = vi.hoisted(() => {
  const state = {
    calls: [] as Array<{ file: string; args: string[] }>,
    // Decides each async child process: return a string (stdout), throw, or return 'pending' to
    // hold it until the test settles it through `pending`.
    respond: (_file: string, _args: string[]): string => '',
    pending: [] as Array<{ call: { file: string; args: string[] }; resolve: (stdout: string) => void; reject: (err: Error) => void }>,
    plist: '',
  }
  return state
})

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const { promisify: p } = await import('node:util')
  const execFile = vi.fn(() => { throw new Error('callback execFile is not used by this path') }) as unknown as typeof real.execFile
  // The code under test calls promisify(execFile); answer through the same custom hook the real
  // execFile carries, so it resolves to { stdout, stderr } exactly as in production.
  ;(execFile as unknown as Record<symbol, unknown>)[p.custom] = (file: string, args: string[] = []) => {
    const call = { file, args }
    h.calls.push(call)
    return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      let out: string
      try {
        out = h.respond(file, args)
      } catch (err) {
        reject(err)
        return
      }
      if (out === 'pending') {
        h.pending.push({ call, resolve: (stdout) => resolve({ stdout, stderr: '' }), reject })
        return
      }
      resolve({ stdout: out, stderr: '' })
    })
  }
  return {
    ...real,
    execFile,
    execFileSync: vi.fn(() => { throw new Error('execFileSync is not expected on the hard-restart path') }),
    execSync: vi.fn((cmd: string, opts?: unknown) => /^which [a-z-]+$/.test(cmd) ? real.execSync(cmd, opts as never) : ''),
    spawnSync: vi.fn(() => ({ status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null })),
    exec: vi.fn(() => { throw new Error('exec is not allowed in this test') }),
    spawn: vi.fn(() => { throw new Error('spawn is not allowed in this test') }),
  }
})

vi.mock('../platform.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../platform.js')>()
  return { ...real, makeLazyBinResolver: (name: string) => () => `/nonexistent/fake-${name}` }
})

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

// The launchd leg needs a plist that exists; point it at a temp file.
vi.mock('../web/main-agent.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/main-agent.js')>()
  const { mkdtempSync: mk, writeFileSync: wf } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  h.plist = j(mk(j(td(), 'hr-async-')), 'com.test.channels.plist')
  wf(h.plist, '<plist/>')
  return { ...real, MAIN_CHANNELS_PLIST: h.plist }
})

vi.mock('../web/agent-process.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/agent-process.js')>()
  return {
    ...real,
    stampFableOverageConsentSharedRoots: vi.fn(),
    ensureSharedClaudeOnboarded: vi.fn(),
    scheduleIdentitySetup: vi.fn(async () => {}),
  }
})

vi.mock('../web/main-auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/main-auth.js')>()
  return {
    ...real,
    prepareMainAuth: vi.fn(() => ({ decision: { configured: 'subscription', effective: 'subscription', conflict: null }, result: { ok: true, failed: [] } })),
  }
})

vi.mock('../web/main-custom-provider-env.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/main-custom-provider-env.js')>()
  return { ...real, mainCustomProviderLaunchEnv: vi.fn(() => null) }
})

vi.mock('../web/channel-poller-reap.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/channel-poller-reap.js')>()
  return { ...real, scheduleGromzoOrphanReap: vi.fn() }
})

vi.mock('../web/channel-plugin-unlock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/channel-plugin-unlock.js')>()
  return { ...real, schedulePluginUnlockAfterRespawn: vi.fn() }
})

vi.mock('../web/main-extra-plugins-settings.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/main-extra-plugins-settings.js')>()
  return { ...real, writeMainExtraPluginsSettings: vi.fn(() => null) }
})

// The create path announces a recreate; nothing may leave the test.
vi.mock('../web/routine-alert.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/routine-alert.js')>()
  return { ...real, sendRoutineAlert: vi.fn(), sendOwnerActionAlert: vi.fn() }
})

const scheduleHardRestartVerify = vi.fn()
vi.mock('../web/hard-restart-verify.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/hard-restart-verify.js')>()
  return { ...real, scheduleHardRestartVerify }
})

const { hardRestartMarveenChannels, lastMainRespawnAt, mainRespawnInFlight, createMainChannelsSession } = await import('../web/channel-monitor.js')
const cp = await import('node:child_process')
const { logger } = await import('../logger.js')
const { mainRespawnHold, _resetMainRespawnHoldForTest } = await import('../web/main-respawn-hold.js')

const realPlatform = process.platform
beforeAll(() => { Object.defineProperty(process, 'platform', { value: 'darwin' }) }) // the launchd leg
afterAll(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform })
  rmSync(join(h.plist, '..'), { recursive: true, force: true })
})

const isListPanes = (c: Call) => c.args[0] === 'list-panes'
const isLaunchctl = (c: Call, verb: string) => c.file === '/bin/launchctl' && c.args[0] === verb
const count = (pred: (c: Call) => boolean) => h.calls.filter(pred).length

// The pane pid before the reload, then the pid after it (a different one = the reload took effect).
function paneAnswers(before: string, after: string): void {
  let reloaded = false
  h.respond = (file, args) => {
    if (file === '/bin/launchctl' && args[0] === 'load') reloaded = true
    if (args[0] === 'list-panes') return (reloaded ? after : before) + '\n'
    return ''
  }
}

// A new pane pid after every launchctl load (each reload takes effect); `unloadAnswers` decides the
// n-th unload (1-based): '' to succeed, 'pending' to hold it, or throw to fail it.
function perLoadAnswers(unloadAnswers: (n: number) => string = () => ''): void {
  let loads = 0
  let unloads = 0
  h.respond = (file, args) => {
    if (file === '/bin/launchctl' && args[0] === 'unload') return unloadAnswers(++unloads)
    if (file === '/bin/launchctl' && args[0] === 'load') loads++
    if (args[0] === 'list-panes') return `${100 + loads * 100}\n`
    return ''
  }
}
const indexOfNth = (pred: (c: Call) => boolean, n: number): number => {
  let seen = 0
  return h.calls.findIndex((c) => pred(c) && ++seen === n)
}

beforeEach(() => {
  h.calls.length = 0
  h.pending.length = 0
  h.respond = () => ''
  scheduleHardRestartVerify.mockClear()
  _resetMainRespawnHoldForTest()
})

afterEach(async () => {
  // Isolation: a test that failed midway must not leave a restart running (or queued) for the next
  // test to queue behind. Fail what is still pending and let the fake clock run the rest out; a
  // queued trailing run only reaches its first child process after that, so repeat (bounded).
  for (let round = 0; round < 5; round++) {
    for (const p of h.pending.splice(0)) p.reject(new Error('test ended'))
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(60_000)
    else await new Promise((r) => setTimeout(r, 0))
    if (h.pending.length === 0 && !mainRespawnInFlight()) break
  }
  vi.useRealTimers()
})

describe('(a) the event loop keeps running while a restart waits on its child process', () => {
  it('a timer fires while launchctl unload is still pending; the restart then finishes on its own', async () => {
    h.respond = (file, args) => {
      if (file === '/bin/launchctl' && args[0] === 'unload') return 'pending'
      if (args[0] === 'list-panes') return '4242\n'
      return ''
    }
    let settled = false
    const restart = hardRestartMarveenChannels().then((r) => { settled = true; return r })

    // A real timer, on the real loop. With the synchronous restart this callback could not run
    // until launchctl returned (the 5.7 s / 131 s freezes).
    const fired = await new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 20))
    expect(fired).toBe(true)
    expect(settled).toBe(false)
    expect(h.pending.map((p) => p.call.args[0])).toEqual(['unload'])
    expect(mainRespawnInFlight()).toBe(true)

    // The child fails: the same launchctl-failure answer as before.
    h.pending[0].reject(new Error('launchctl: unload failed'))
    await expect(restart).resolves.toEqual({ ok: false, error: 'launchctl: unload failed' })
    expect(mainRespawnInFlight()).toBe(false)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(0)
  })

  it('the 2 s gap between unload and load is a timer, not a blocking sleep', async () => {
    vi.useFakeTimers()
    paneAnswers('100', '200')
    const restart = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(1_999)
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(1)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(1)
    await expect(restart).resolves.toEqual({ ok: true })
    // No /bin/sleep child at all any more.
    expect(h.calls.some((c) => c.file === '/bin/sleep')).toBe(false)
    expect(scheduleHardRestartVerify).toHaveBeenCalledTimes(1)
  })
})

describe('(b) coalescing: one trailing restart for the calls made during a run', () => {
  it('a call during a restart queues exactly one trailing restart, started only after the running one finished', async () => {
    vi.useFakeTimers()
    perLoadAnswers()
    const first = hardRestartMarveenChannels()
    const second = hardRestartMarveenChannels()
    expect(second).not.toBe(first)
    // Nothing of the trailing restart runs under the first one.
    await vi.advanceTimersByTimeAsync(1_999)
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(1)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    await expect(first).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(second).resolves.toEqual({ ok: true })
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(2)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(2)
    // Strictly one after the other: the second unload comes after the first load.
    expect(indexOfNth((c) => isLaunchctl(c, 'unload'), 2)).toBeGreaterThan(indexOfNth((c) => isLaunchctl(c, 'load'), 1))
    expect(scheduleHardRestartVerify).toHaveBeenCalledTimes(2)
    // And no third one.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(2)
    expect(mainRespawnInFlight()).toBe(false)
  })

  it('the queued caller gets the trailing restart\'s own result, not the running one\'s', async () => {
    vi.useFakeTimers()
    perLoadAnswers((n) => { if (n === 1) throw new Error('first unload failed'); return '' })
    const first = hardRestartMarveenChannels()
    const second = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(first).resolves.toEqual({ ok: false, error: 'first unload failed' })
    await expect(second).resolves.toEqual({ ok: true })
  })

  it('three calls during a run still make only one trailing restart, and all three get its result', async () => {
    vi.useFakeTimers()
    perLoadAnswers((n) => { if (n === 2) throw new Error('trailing unload failed'); return '' })
    const first = hardRestartMarveenChannels()
    const a = hardRestartMarveenChannels()
    const b = hardRestartMarveenChannels()
    const c = hardRestartMarveenChannels()
    expect(a).not.toBe(first)
    expect(b).toBe(a)
    expect(c).toBe(a)
    await vi.advanceTimersByTimeAsync(4_000)
    await expect(first).resolves.toEqual({ ok: true })
    const trailing = { ok: false, error: 'trailing unload failed' }
    await expect(a).resolves.toEqual(trailing)
    await expect(b).resolves.toEqual(trailing)
    await expect(c).resolves.toEqual(trailing)
    expect(count((c2) => isLaunchctl(c2, 'unload'))).toBe(2)
    expect(count((c2) => isLaunchctl(c2, 'load'))).toBe(1) // the trailing one failed at its unload
    await vi.advanceTimersByTimeAsync(30_000)
    expect(count((c2) => isLaunchctl(c2, 'unload'))).toBe(2)
  })

  it('no call during a run, no trailing restart', async () => {
    vi.useFakeTimers()
    perLoadAnswers()
    const only = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(only).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(1)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(1)
    expect(scheduleHardRestartVerify).toHaveBeenCalledTimes(1)
    expect(mainRespawnInFlight()).toBe(false)
  })

  it('a call during the trailing run queues the next one behind it', async () => {
    vi.useFakeTimers()
    perLoadAnswers()
    const first = hardRestartMarveenChannels()
    const second = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(2_000)
    await first // the trailing one is running now
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(2)
    const third = hardRestartMarveenChannels()
    expect(third).not.toBe(second)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(second).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(third).resolves.toEqual({ ok: true })
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(3)
    expect(indexOfNth((c) => isLaunchctl(c, 'unload'), 3)).toBeGreaterThan(indexOfNth((c) => isLaunchctl(c, 'load'), 2))
  })

  it('after it settled, the next call is a new restart, started straight away', async () => {
    vi.useFakeTimers()
    paneAnswers('100', '200')
    const first = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(2_000)
    await first
    paneAnswers('200', '300')
    const next = hardRestartMarveenChannels()
    expect(next).not.toBe(first)
    await vi.advanceTimersByTimeAsync(0) // past the pane-pid read, no timer involved
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(2) // not queued behind anything
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(next).resolves.toEqual({ ok: true })
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(2)
  })

  it('a failed restart releases the slot too', async () => {
    h.respond = (file, args) => {
      if (file === '/bin/launchctl' && args[0] === 'unload') throw new Error('boom')
      return '100\n'
    }
    const failed = hardRestartMarveenChannels()
    await expect(failed).resolves.toMatchObject({ ok: false })
    expect(mainRespawnInFlight()).toBe(false)
    const again = hardRestartMarveenChannels()
    expect(again).not.toBe(failed)
    await expect(again).resolves.toMatchObject({ ok: false })
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(2)
  })
})

describe('(c) the fallback still runs', () => {
  it('a reload whose pane pid never changes polls for the full window, then falls through to respawn-pane', async () => {
    vi.useFakeTimers()
    h.respond = (_file, args) => (args[0] === 'list-panes' ? '777\n' : '')
    const restart = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(2_000) // unload -> load
    const pollsAfterLoad = () => h.calls.slice(h.calls.findIndex((c) => isLaunchctl(c, 'load'))).filter(isListPanes).length
    expect(pollsAfterLoad()).toBe(1) // the first read right after load
    expect(h.calls.some((c) => c.args[0] === 'respawn-pane')).toBe(false)
    await vi.advanceTimersByTimeAsync(8_000) // LAUNCHD_EFFECT_TIMEOUT_MS, polled every 1 s
    await expect(restart).resolves.toEqual({ ok: true })
    expect(pollsAfterLoad()).toBeGreaterThanOrEqual(8)
    const respawn = h.calls.find((c) => c.args[0] === 'respawn-pane')
    expect(respawn, 'respawn-pane fallback did not run').toBeDefined()
    expect(respawn!.args.slice(0, 3)).toEqual(['respawn-pane', '-k', '-t'])
    expect(scheduleHardRestartVerify).toHaveBeenCalledTimes(1)
  })

  it('a respawn-pane that fails reports the same not-ok answer as before', async () => {
    vi.useFakeTimers()
    h.respond = (_file, args) => {
      if (args[0] === 'respawn-pane') throw new Error('respawn-pane: server exited unexpectedly')
      return args[0] === 'list-panes' ? '777\n' : ''
    }
    const restart = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(restart).resolves.toEqual({ ok: false, error: 'hard restart failed: tmux respawn-pane failed' })
    expect(scheduleHardRestartVerify).not.toHaveBeenCalled()
  })
})

describe('(d) what the other respawners see while a restart is in flight', () => {
  it('lastMainRespawnAt() reads now, and the scheduler hold is in flight -- with no settle after a launchd reload', async () => {
    let releaseUnload: (() => void) | null = null
    let reloaded = false
    h.respond = (file, args) => {
      if (file === '/bin/launchctl' && args[0] === 'unload' && !releaseUnload) return 'pending'
      if (file === '/bin/launchctl' && args[0] === 'load') reloaded = true
      if (args[0] === 'list-panes') return reloaded ? '200\n' : '100\n'
      return ''
    }
    const restart = hardRestartMarveenChannels()
    await new Promise((r) => setTimeout(r, 10))
    expect(h.pending).toHaveLength(1)
    // In flight, the grace reads the current time itself (the stamps are written only at the end).
    const now = Date.now()
    expect(Math.abs(lastMainRespawnAt() - now)).toBeLessThan(5)
    expect(mainRespawnHold(now)).toBe('in-flight')

    vi.useFakeTimers()
    releaseUnload = () => {}
    h.pending[0].resolve('')
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(restart).resolves.toEqual({ ok: true })
    expect(mainRespawnInFlight()).toBe(false)
    // The launchd leg never had a settle window; it does not get one now.
    expect(mainRespawnHold(Date.now())).toBeNull()
  })

  it('the grace and the scheduler hold cover the whole chain, the hand-off between the runs included', async () => {
    vi.useFakeTimers()
    perLoadAnswers((n) => (n === 2 ? 'pending' : '')) // hold the trailing run at its unload
    const first = hardRestartMarveenChannels()
    // A caller of the first run resumes between the two runs: it must still see a respawn in flight.
    let atHandOff: { inFlight: boolean; hold: string | null; grace: number; now: number } | null = null
    first.then(() => {
      atHandOff = { inFlight: mainRespawnInFlight(), hold: mainRespawnHold(Date.now()), grace: lastMainRespawnAt(), now: Date.now() }
    })
    const second = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(2_000)
    await first
    expect(atHandOff).not.toBeNull()
    expect(atHandOff!.inFlight).toBe(true)
    expect(atHandOff!.hold).toBe('in-flight')
    expect(atHandOff!.grace).toBe(atHandOff!.now)
    // Inside the trailing run.
    expect(h.pending.map((p) => p.call.args[0])).toEqual(['unload'])
    expect(mainRespawnInFlight()).toBe(true)
    expect(mainRespawnHold(Date.now())).toBe('in-flight')
    expect(lastMainRespawnAt()).toBe(Date.now())
    h.pending[0].resolve('')
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(second).resolves.toEqual({ ok: true })
    // The chain is over: released once, no settle on the launchd path.
    expect(mainRespawnInFlight()).toBe(false)
    expect(mainRespawnHold(Date.now())).toBeNull()
  })
})

// Must stay the LAST describes of this file: a successful create starts the 6-minute create grace
// (module state), which would answer every later create call with 'grace' on its own.
describe('(e) review F1: no second channels.sh while a restart chain is in flight', () => {
  const GUARD_LINE = 'Main channels session absent while a hard restart is in progress -- not starting channels.sh; the restart brings the session back (ASYNCHARDRESTART1205)'
  const guardLogged = () => vi.mocked(logger.info).mock.calls.filter((c) => c[1] === GUARD_LINE).length
  const channelsSpawns = () => vi.mocked(cp.spawn).mock.calls.filter((c) => c[0] === '/bin/bash' && String((c[1] as string[] | undefined)?.[0]).endsWith('channels.sh'))
  const fakeChild = (() => ({ unref() {} })) as unknown as typeof cp.spawn

  beforeEach(() => {
    vi.mocked(cp.spawn).mockClear()
    vi.mocked(logger.info).mockClear()
  })

  it('a launch click in the unload -> load gap gets "grace" and starts nothing', async () => {
    vi.useFakeTimers()
    perLoadAnswers()
    const restart = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(1_000) // unloaded, not loaded yet: the session is missing on purpose
    expect(count((c) => isLaunchctl(c, 'unload'))).toBe(1)
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(0)
    expect(createMainChannelsSession()).toBe('grace')
    expect(channelsSpawns()).toHaveLength(0)
    expect(guardLogged()).toBe(1) // the guard answered, not the create grace (no create has happened yet)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(restart).resolves.toEqual({ ok: true })
    expect(count((c) => isLaunchctl(c, 'load'))).toBe(1)
  })

  it('the same while a trailing restart is queued, and inside the trailing run', async () => {
    vi.useFakeTimers()
    perLoadAnswers((n) => (n === 2 ? 'pending' : ''))
    const first = hardRestartMarveenChannels()
    const second = hardRestartMarveenChannels()
    expect(createMainChannelsSession()).toBe('grace') // running + queued
    await vi.advanceTimersByTimeAsync(2_000)
    await first
    expect(createMainChannelsSession()).toBe('grace') // the trailing run, at its unload
    expect(channelsSpawns()).toHaveLength(0)
    expect(guardLogged()).toBe(2)
    h.pending[0].resolve('')
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(second).resolves.toEqual({ ok: true })
  })

  it("the chain's own pane-gone fallback still recreates the session via channels.sh", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    vi.mocked(cp.spawn).mockImplementationOnce(fakeChild)
    h.respond = (_file, args) => {
      if (args[0] === 'respawn-pane') throw new Error("can't find pane: main")
      return args[0] === 'list-panes' ? '777\n' : '' // the reload has no effect -> respawn-pane fallback
    }
    const restart = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(restart).resolves.toEqual({ ok: true })
    expect(channelsSpawns()).toHaveLength(1)
    expect(guardLogged()).toBe(0)
  })

  it('normal path unchanged: with nothing in flight, an absent session is created via channels.sh', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T01:00:00Z')) // past the create grace of the previous test
    vi.mocked(cp.spawn).mockImplementationOnce(fakeChild)
    expect(mainRespawnInFlight()).toBe(false)
    expect(createMainChannelsSession()).toBe('started')
    expect(channelsSpawns()).toHaveLength(1)
    expect(channelsSpawns()[0][2]).toMatchObject({ detached: true, stdio: 'ignore' })
    expect(guardLogged()).toBe(0)
  })
})

describe('(f) the other restart paths that can now run during a restart look at it first (source)', () => {
  const src = readFileSync(fileURLToPath(new URL('../web/channel-monitor.ts', import.meta.url)), 'utf-8')
  const fnBody = (header: string) => {
    const a = src.indexOf(header)
    expect(a, header).toBeGreaterThan(0)
    return src.slice(a, src.indexOf('\n}\n', a))
  }

  it('the post-resume plugin guard does not escalate while a main respawn is in flight', () => {
    const body = fnBody('function schedulePostResumePluginGuard')
    const check = body.indexOf('if (mainRespawnsInFlight > 0) {')
    expect(check).toBeGreaterThan(0)
    expect(check).toBeLessThan(body.indexOf('getClaudePidForSession('))
    expect(check).toBeLessThan(body.indexOf('await respawnMarveenSessionFresh()'))
  })

  it('the plan-rotation continue restart reads the in-flight state (runMainContinueRestart skips the resume then)', () => {
    expect(fnBody('export function restartMainForRotationContinue')).toMatch(/^    restartInFlight: mainRespawnInFlight,$/m)
  })

  it("the session create's guard lets only the chain's own fallback through", () => {
    expect(fnBody('export function createMainChannelsSession')).toContain('if (hardRestartChainInFlight() && !(opts.fromFreshRespawn && hardRestartFallbackActive)) {')
    expect(fnBody('async function respawnMarveenSessionFresh')).toContain('createMainChannelsSession({ fromFreshRespawn: true })')
  })
})

// SUBMARKER1217: a marked launch that must not start. The respawn-pane fallback is refused before anything is reaped
// or respawned, and the restart answer names the reason, as for a custom provider that cannot be used.
describe('(g) SUBMARKER1217: a subscription-marker stop refuses the fallback respawn', () => {
  it('no respawn-pane, no verify, and the answer names the marker reason', async () => {
    const ma = await import('../web/main-auth.js')
    vi.mocked(ma.prepareMainAuth).mockImplementationOnce(() => {
      throw new ma.MainAuthMarkedStop('marker-token', 'shared', 'main-auth: subscription marker: launch stopped (marker-token)')
    })
    vi.useFakeTimers()
    h.respond = (_file, args) => (args[0] === 'list-panes' ? '777\n' : '')
    const restart = hardRestartMarveenChannels()
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(restart).resolves.toEqual({ ok: false, error: `restart refused, the main agent's running session is kept: ${ma.mainAuthConflictText('marker-token')}` })
    expect(h.calls.some((c) => c.args[0] === 'respawn-pane')).toBe(false)
    expect(scheduleHardRestartVerify).not.toHaveBeenCalled()
  })
})
