import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claudePidFromPsTable } from '../web/channel-plugin-unlock.js'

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
  const helper = readFileSync(join(__dirname, '..', 'web', 'channel-plugin-unlock.ts'), 'utf-8')

  it('getSessionClaudePid resolves through claudePidFromPsTable, not the raw pane_pid', () => {
    const start = helper.indexOf('function getSessionClaudePid')
    expect(start).toBeGreaterThan(0)
    const body = helper.slice(start, helper.indexOf('\n}\n', start))
    expect(body).toMatch(/claudePidFromPsTable\(panePid, table\)/)
    expect(body).toMatch(/'-A', '-o', 'pid=,ppid=,comm='/)
  })
})
