// ASYNCHARDRESTART1205 (review question): the nightly auto-restart of the main session waits out a
// main restart that is already in flight.
//
// The dashboard's hard restart of the main session is async now, so the auto-restart sweep can run
// in the middle of one; before, the synchronous restart held the event loop and the sweep could not.
// A due main restart in that window would kickstart the launchd job between its unload and its load
// (or restart the channels.sh the load just started), or respawn-pane into the restart on tmux hosts.
// Pinned here through the real checkAutoRestartAgent: a due slot is deferred while a main respawn is
// in flight, and it still fires on the next tick once nothing is in flight. No child process runs.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, execFileSync: vi.fn(() => { throw new Error('no child process may run in this test') }) }
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../web/agent-config.js')>(),
  readAgentEngineConfigSafe: () => ({ engine: 'claude' }),
  readAgentRemoteHost: () => null,
  listAgentNames: () => [],
}))
vi.mock('../web/agent-process.js', () => ({
  agentRunState: vi.fn(() => 'running'),
  agentSessionName: (name: string) => `agent-${name}`,
  restartAgentProcess: vi.fn(async () => {}),
  capturePane: vi.fn(() => 'idle pane'),
}))
vi.mock('../pane-state.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../pane-state.js')>(),
  paneLooksIdle: () => true,
}))
vi.mock('../web/auto-restart-store.js', () => ({ readAutoRestartConfig: vi.fn() }))
vi.mock('../web/context-guard-store.js', () => ({ readContextGuardConfig: vi.fn(() => ({})) }))
vi.mock('../context-guard.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../context-guard.js')>(),
  dailyHandoffArmed: () => false,
}))
vi.mock('../web/context-guard-runner.js', () => ({ getHardGuardPhase: () => 'idle' }))
vi.mock('../db.js', () => ({ createAgentMessage: vi.fn(), hasOpenInboundQuestion: () => false }))
// The tmux leg on every host, so the restart is the (stubbed) in-process respawn, never launchctl.
vi.mock('../auto-restart.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../auto-restart.js')>(),
  mainRestartMechanism: () => 'tmux-respawn',
}))
const respawnMainSessionFresh = vi.fn()
const mainRespawnInFlight = vi.fn(() => false)
vi.mock('../web/channel-monitor.js', () => ({ respawnMainSessionFresh, mainRespawnInFlight }))

const { readAutoRestartConfig } = await import('../web/auto-restart-store.js')
const { checkAutoRestartAgent } = await import('../web/auto-restart-runner.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { logger } = await import('../logger.js')
const cp = await import('node:child_process')

const HOUR = 3_600_000
const DEFER_LINE = 'auto-restart: a main session restart is already in progress, deferring to next tick (ASYNCHARDRESTART1205)'

describe('nightly auto-restart of the main session vs. a main restart in flight', () => {
  beforeEach(() => {
    vi.mocked(readAutoRestartConfig).mockReturnValue({ enabled: true, mode: 'fresh', dailyTime: null, intervalHours: 1, openQuestionDeferralCapHours: 24 })
  })

  it('a due slot waits while a main respawn is in flight, then fires on the next tick', async () => {
    const t0 = Date.UTC(2030, 0, 1, 2, 0, 0)
    await checkAutoRestartAgent(MAIN_AGENT_ID, t0) // seed on first sight
    expect(respawnMainSessionFresh).not.toHaveBeenCalled()

    mainRespawnInFlight.mockReturnValue(true)
    await checkAutoRestartAgent(MAIN_AGENT_ID, t0 + HOUR + 1_000) // due
    expect(respawnMainSessionFresh).not.toHaveBeenCalled()
    expect(vi.mocked(logger.info).mock.calls.some((c) => c[1] === DEFER_LINE)).toBe(true)

    mainRespawnInFlight.mockReturnValue(false)
    await checkAutoRestartAgent(MAIN_AGENT_ID, t0 + HOUR + 61_000) // next tick, still due
    expect(respawnMainSessionFresh).toHaveBeenCalledTimes(1)
    expect(vi.mocked(cp.execFileSync)).not.toHaveBeenCalled()
  })
})
