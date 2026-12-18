import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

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
import { claudePidFromPsTable, schedulePluginUnlockAfterRespawn } from '../web/channel-plugin-unlock.js'

// UNLOCKPANEPID1217: the unlock probe must look for the plugin poller under the
// CLAUDE process, not under the tmux pane leader. Every channel session is
// launched as `sh -c '...; claude ...'`, so the pane leader is `sh`, claude is
// its child and the bun poller is a grandchild of the leader. Handed the leader,
// the direct-child probe read every healthy plugin as absent (measured
// 2026-12-17: 120 "absent" / 0 "present" in dashboard.log) and typed /mcp after
// every respawn. The ps tables below are the measured shapes from that host.

describe('claudePidFromPsTable', () => {
  it('wrapper shape: pane leader is sh, returns the claude child (not the sh pid)', () => {
    const table = [
      '3585959       1 sh',
      '3585963 3585959 claude',
      '3586080 3585963 bun',
    ].join('\n')
    expect(claudePidFromPsTable(3585959, table)).toBe(3585963)
  })

  it('wrapper shape with bash leader (worker sessions)', () => {
    const table = ['  780     1 bash', '  803   780 claude'].join('\n')
    expect(claudePidFromPsTable(780, table)).toBe(803)
  })

  it('direct shape: the pane leader is claude itself', () => {
    const table = ['  500     1 claude', '  510   500 bun'].join('\n')
    expect(claudePidFromPsTable(500, table)).toBe(500)
  })

  it('macOS ps prints the full path in comm: compared by basename', () => {
    const table = ['  900     1 /bin/sh', '  901   900 /Users/x/.local/bin/claude'].join('\n')
    expect(claudePidFromPsTable(900, table)).toBe(901)
  })

  it('no claude at or under the leader: null (the probe skips, never types blind)', () => {
    const table = ['  900     1 sh', '  901   900 node', '  902   901 claude'].join('\n')
    expect(claudePidFromPsTable(900, table)).toBeNull()
  })

  it('ignores a claude that is not a child of this pane', () => {
    const table = ['  900     1 sh', '  950     1 claude'].join('\n')
    expect(claudePidFromPsTable(900, table)).toBeNull()
  })

  it('does not match a comm that merely contains claude', () => {
    const table = ['  900     1 sh', '  901   900 claude-helper'].join('\n')
    expect(claudePidFromPsTable(900, table)).toBeNull()
  })
})

describe('runUnlockProbe feeds the resolved claude pid to the poller probe', () => {
  // Behaviour, not source text (review on #3604): driven through the real
  // schedulePluginUnlockAfterRespawn with a fake tmux / ps / pgrep, so a
  // getSessionClaudePid that still calls claudePidFromPsTable but returns the
  // raw pane pid fails here. No child process runs.
  const SH_PID = 3585959
  const CLAUDE_PID = 3585963
  const PS_TABLE = [
    `${SH_PID}       1 sh`,
    `${CLAUDE_PID} ${SH_PID} claude`,
    `3586080 ${CLAUDE_PID} bun`,
  ].join('\n')
  let pgrepParents: string[]
  let keys: string[]

  beforeEach(() => {
    vi.useFakeTimers()
    pgrepParents = []
    keys = []
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function fakeChildren(psTable: string) {
    vi.mocked(execFileSync).mockImplementation(((file: string, args: readonly string[] = []) => {
      if (args[0] === 'list-panes') return `${SH_PID}\n`
      if (file === '/bin/ps') {
        expect(args).toEqual(['-A', '-o', 'pid=,ppid=,comm='])
        return psTable
      }
      if (file === '/usr/bin/pgrep') {
        const parent = args[args.indexOf('-P') + 1]
        pgrepParents.push(parent)
        // The bun poller is a child of claude only, as on the measured host.
        if (parent === String(CLAUDE_PID) && args.includes('bun')) return '3586080\n'
        throw Object.assign(new Error('no match'), { status: 1 })
      }
      if (args[0] === 'send-keys') { keys.push(args.slice(3).join(' ')); return '' }
      if (args[0] === 'capture-pane') return ''
      throw new Error(`unexpected child process in test: ${file} ${args.join(' ')}`)
    }) as unknown as typeof execFileSync)
  }

  it('wrapper shape: the poller probe runs under the claude pid, finds the poller, types nothing', async () => {
    fakeChildren(PS_TABLE)
    schedulePluginUnlockAfterRespawn('agent-pidtest', 'telegram')
    await vi.advanceTimersByTimeAsync(35_000)
    expect(pgrepParents.length).toBeGreaterThan(0)
    expect(pgrepParents.every(p => p === String(CLAUDE_PID))).toBe(true)
    expect(pgrepParents).not.toContain(String(SH_PID))
    expect(keys).toEqual([])
  })

  it('no claude under the pane leader: no poller probe and no keystrokes', async () => {
    fakeChildren(`${SH_PID}       1 sh`)
    schedulePluginUnlockAfterRespawn('agent-pidtest', 'telegram')
    await vi.advanceTimersByTimeAsync(35_000)
    expect(pgrepParents).toEqual([])
    expect(keys).toEqual([])
  })
})
