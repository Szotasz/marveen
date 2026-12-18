// ALERTINBOX1128: the "main session was wedged, I restarted it" report (main-stuck-tool-call:*) is about the main
// agent's own session, so it is sent ownerDirect: with ALERT_ROUTE=main-agent it must not land in the inbox of the
// session that was just restarted. Driven like stuck-tool-call-deferral-refire.test.ts: the real checkSession, poll
// by poll, on a frozen pane, up to the recovery; the routine alert is recorded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const state = { pane: '', resumeOk: true }
  return {
    state,
    resume: vi.fn(async () => state.resumeOk),
    routine: vi.fn((..._args: unknown[]) => true),
    alert: vi.fn((..._args: unknown[]) => {}),
  }
})

vi.mock('node:child_process', () => ({
  execFileSync: (file: string, args: string[]) => {
    if (args[0] === 'list-panes') return '100\n'
    if (args.includes('%cpu=')) return '1.8\n'
    if (args.includes('pid=,ppid=,stat=,cputime=,comm=')) {
      return '100 1 S+ 5:00.00 /opt/homebrew/bin/claude\n150 100 S 0:30.00 /opt/homebrew/bin/bun\n'
    }
    throw new Error(`unexpected exec ${file} ${args.join(' ')}`)
  },
}))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../platform.js', () => ({ resolveFromPath: () => '/usr/bin/tmux' }))
vi.mock('../config.js', () => ({ PROJECT_ROOT: '/nonexistent-project-root', STORE_DIR: '/nonexistent-store-dir' }))
vi.mock('../web/agent-process.js', () => ({ withTmuxBatch: (fn: () => unknown) => fn(), capturePane: () => h.state.pane, isAgentRunning: () => false, agentSessionName: (a: string) => a, agentHasChannel: () => true }))
vi.mock('../web/agent-config.js', () => ({ listAgentNames: () => [], readAgentRemoteHost: () => null }))
vi.mock('../web/state-observer.js', () => ({ STATE_OBSERVER_STATE_DIR: '/nonexistent-state-dir' }))
vi.mock('../web/active-model.js', () => ({ readTranscriptMtimeAcrossConfigDirs: () => null }))
vi.mock('../web/inbound-probe.js', () => ({ mainConfigRoots: () => [] }))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'main-test', withoutMainAgent: (a: string[]) => a }))
vi.mock('../web/channel-monitor.js', () => ({
  resumeMarveenSession: h.resume,
  sendAlert: h.alert,
  lastMainRespawnAt: () => 0,
  MARVEEN_POST_RESPAWN_GRACE_MS: 120_000,
}))
vi.mock('../web/routine-alert.js', () => ({ sendRoutineAlert: h.routine, sendOwnerActionAlert: vi.fn() }))

let startWatcher: typeof import('../web/stuck-tool-call-watcher.js').startStuckToolCallWatcher
const FROZEN_PANE = ['⏺ Bash(python3 harness.py)', '  ⎿  Running…', '', '✻ Baked for 20s', ''].join('\n')

// The first verdict (and the recovery) comes at poll 7; ten polls cover it.
async function driveToRecovery(): Promise<void> {
  const timer = startWatcher()
  try {
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(i === 0 ? 35_000 : 30_000)
  } finally {
    clearInterval(timer)
  }
}

beforeEach(async () => {
  vi.resetModules()
  startWatcher = (await import('../web/stuck-tool-call-watcher.js')).startStuckToolCallWatcher
  vi.useFakeTimers()
  h.state.pane = FROZEN_PANE
  h.state.resumeOk = true
  h.resume.mockClear()
  h.routine.mockClear()
  h.alert.mockClear()
})
afterEach(() => { vi.useRealTimers() })

describe('the main session stuck-tool-call reports are ownerDirect', () => {
  it('a recovery that worked: the routine report names the main session and is ownerDirect', async () => {
    await driveToRecovery()
    expect(h.resume).toHaveBeenCalledTimes(1)
    expect(h.routine).toHaveBeenCalledTimes(1)
    const [key, text, opts] = h.routine.mock.calls[0]
    expect(key).toBe('main-stuck-tool-call:main-test')
    expect(String(text)).toContain('A fő session beragadt')
    expect(opts).toEqual({ ownerDirect: true })
  })

  it('a recovery that failed: the alert is ownerDirect too (unchanged)', async () => {
    h.state.resumeOk = false
    await driveToRecovery()
    expect(h.routine).not.toHaveBeenCalled()
    expect(h.alert).toHaveBeenCalledTimes(1)
    expect(h.alert.mock.calls[0][1]).toEqual({ kind: 'main-stuck-tool-call-failed', ownerDirect: true })
  })
})
