// UNLOCKPIDRECHECK1219: the unlock keystrokes are meant for the claude process
// the probe judged. With awaited settle timers the session can be respawned (or
// its claude can exit) between two keystrokes; the next key would then land in a
// fresh claude, where Up recalls the prompt history and Enter submits it. After
// every settle the pane's claude pid is read again, and a changed or missing pid
// stops the sequence with no further key. Driven through the real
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

import { execFileSync } from 'node:child_process'
import { logger } from '../logger.js'
import { schedulePluginUnlockAfterRespawn, isUnlockSequenceInFlight } from '../web/channel-plugin-unlock.js'
import { tryAcquireSessionSendLane, __resetSessionSendLocks } from '../web/session-send-lock.js'

const SESSION = 'agent-pidrecheck'
const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
// Provider visible after /mcp opens: the full Up+Enter+Enter+Esc+Esc branch.
const PANE_LISTED = ['  plugin:telegram:telegram · ✘ failed', SEP, '❯ ', SEP, FOOTER].join('\n')
// Provider absent from the /mcp list: the Escape + /reload-plugins branch.
const PANE_ABSENT = [SEP, '❯ ', SEP, FOOTER].join('\n')
const FULL = ['/mcp Enter', 'Up', 'Enter', 'Enter', 'Escape', 'Escape']

const mocked = vi.mocked(execFileSync)
let keys: string[]
let pane: string
// The pane leader is claude itself (direct shape); a respawn gives the pane a
// new leader pid, an exit leaves a shell with no claude under it.
let panePid: number
let psTable: string
// Hook run after each key is typed, to change the process tree mid-sequence.
let afterKey: (key: string) => void

function respawnTo(pid: number) {
  panePid = pid
  psTable = `    1     0 init\n ${pid}     1 claude\n`
}
function claudeExits() {
  psTable = `    1     0 init\n ${panePid}     1 sh\n`
}

beforeEach(() => {
  vi.useFakeTimers()
  __resetSessionSendLocks()
  vi.mocked(logger.warn).mockClear()
  keys = []
  pane = PANE_LISTED
  respawnTo(4242)
  afterKey = () => {}
  mocked.mockReset()
  mocked.mockImplementation(((file: string, args: readonly string[] = []) => {
    if (file === '/usr/bin/pgrep') throw Object.assign(new Error('no match'), { status: 1 })
    if (args[0] === 'list-panes') return `${panePid}\n`
    if (file === '/bin/ps') return psTable
    if (args[0] === 'capture-pane') return pane
    if (args[0] === 'send-keys') {
      const key = args.slice(3).join(' ')
      keys.push(key)
      afterKey(key)
      return ''
    }
    throw new Error(`unexpected child process in test: ${file} ${args.join(' ')}`)
  }) as unknown as typeof execFileSync)
})

afterEach(() => {
  vi.useRealTimers()
})

async function runWholeSequence() {
  schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
  await vi.advanceTimersByTimeAsync(35_000 + 11_000)
}

function expectStoppedCleanly() {
  expect(isUnlockSequenceInFlight(SESSION)).toBe(false)
  const release = tryAcquireSessionSendLane(SESSION, null)
  expect(release).not.toBeNull()
  release!()
  const stopLogged = vi.mocked(logger.warn).mock.calls.some(c => String(c[1]).includes('claude pid changed mid-sequence'))
  expect(stopLogged).toBe(true)
}

describe('unlock sequence stops when the claude pid changes mid-sequence (UNLOCKPIDRECHECK1219)', () => {
  it('control: an unchanged pid types the whole sequence', async () => {
    await runWholeSequence()
    expect(keys).toEqual(FULL)
  })

  it('respawn after /mcp opens: no Up, no Enter, nothing more', async () => {
    afterKey = key => { if (key === '/mcp Enter') respawnTo(5151) }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter'])
    expectStoppedCleanly()
  })

  it('respawn after Up: no Enter reaches the new claude', async () => {
    afterKey = key => { if (key === 'Up') respawnTo(5151) }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Up'])
    expectStoppedCleanly()
  })

  it('respawn after the first Enter: no second Enter', async () => {
    let enters = 0
    afterKey = key => { if (key === 'Enter' && ++enters === 1) respawnTo(5151) }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Up', 'Enter'])
    expectStoppedCleanly()
  })

  it('respawn after the second Enter: no Escape into the new claude', async () => {
    let enters = 0
    afterKey = key => { if (key === 'Enter' && ++enters === 2) respawnTo(5151) }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Up', 'Enter', 'Enter'])
    expectStoppedCleanly()
  })

  it('respawn after the first Escape: no second Escape', async () => {
    afterKey = key => { if (key === 'Escape') respawnTo(5151) }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Up', 'Enter', 'Enter', 'Escape'])
    expectStoppedCleanly()
  })

  // Needs the ps-based claude lookup of develop (claudePidFromPsTable, #3604):
  // the pane leader stays, only the claude under it is gone.
  it('claude exits (no claude under the pane any more): stops, never types blind', async () => {
    afterKey = key => { if (key === '/mcp Enter') claudeExits() }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter'])
    expectStoppedCleanly()
  })

  it('the session is gone (tmux list-panes fails): stops, never types blind', async () => {
    let gone = false
    const base = mocked.getMockImplementation()!
    mocked.mockImplementation(((file: string, args: readonly string[] = []) => {
      if (gone && args[0] === 'list-panes') throw Object.assign(new Error("can't find session"), { stderr: Buffer.from("can't find session") })
      return (base as (f: string, a: readonly string[]) => unknown)(file, args)
    }) as unknown as typeof execFileSync)
    afterKey = key => { if (key === 'Up') gone = true }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Up'])
    expectStoppedCleanly()
  })

  it('absent-plugin branch, control: an unchanged pid sends /reload-plugins', async () => {
    pane = PANE_ABSENT
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Escape', '/reload-plugins Enter'])
  })

  it('absent-plugin branch: respawn after the Escape -> no /reload-plugins into the new claude', async () => {
    pane = PANE_ABSENT
    afterKey = key => { if (key === 'Escape') respawnTo(5151) }
    await runWholeSequence()
    expect(keys).toEqual(['/mcp Enter', 'Escape'])
    expectStoppedCleanly()
  })
})

describe('settle delays between the unlock keystrokes are pinned', () => {
  // /mcp opens at T+35 s; then 3000 ms (list render), 1500 (Up), 1500 (first
  // Enter), 3000 (toast after the second Enter), 1500 (first Escape). Each key
  // must be absent 1 ms before its slot and present on it.
  it('types each key exactly on its settle boundary', async () => {
    schedulePluginUnlockAfterRespawn(SESSION, 'telegram')
    await vi.advanceTimersByTimeAsync(35_000)
    expect(keys).toEqual(['/mcp Enter'])
    const steps: Array<[number, string[]]> = [
      [3000, ['/mcp Enter', 'Up']],
      [1500, ['/mcp Enter', 'Up', 'Enter']],
      [1500, ['/mcp Enter', 'Up', 'Enter', 'Enter']],
      [3000, ['/mcp Enter', 'Up', 'Enter', 'Enter', 'Escape']],
      [1500, FULL],
    ]
    for (const [ms, expected] of steps) {
      const before = keys.length
      await vi.advanceTimersByTimeAsync(ms - 1)
      expect(keys.length).toBe(before)
      await vi.advanceTimersByTimeAsync(1)
      expect(keys).toEqual(expected)
    }
  })
})
