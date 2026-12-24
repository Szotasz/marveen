import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// GROMZODISABLESTART1202: switching a stopped agent off Gromzo started it. After mxd's reload the agent is restarted so
// its plugin goes; one that does not run has nothing to unload.

const h = vi.hoisted(() => ({
  state: 'running' as 'running' | 'stopped' | 'unreachable',
  restarted: [] as string[],
  onStatus: () => {},
}))

vi.mock('../logger.js', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { logger: { ...log, child: () => log } }
})
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  agentRunState: () => h.state,
  isAgentRunning: () => h.state === 'running',
  restartAgentProcess: async (name: string) => { h.restarted.push(name); return { ok: true } },
}))
vi.mock('../web/mxd-dash.js', async (orig) => ({
  ...(await orig<typeof import('../web/mxd-dash.js')>()),
  mxdDashCall: async () => { h.onStatus(); return { ok: true, running: true } },
}))

const { restartAfterMxdReload, setGromzoAgentDepsForTest } = await import('../web/routes/gromzo.js')

/** The switch as it stands after the owner's click, then the restart that follows mxd's reload. */
async function afterSwitch(on: boolean): Promise<string[]> {
  setGromzoAgentDepsForTest({
    readFlag: () => on, agents: () => ['zara'],
    readAvatar: () => ({ ok: false, code: 'avatar_missing' }) as never,
  })
  const done = restartAfterMxdReload('zara')
  await vi.runAllTimersAsync()
  await done
  return h.restarted
}

describe('the restart after a Gromzo switch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.state = 'running'
    h.restarted = []
    h.onStatus = () => {}
  })
  afterEach(() => {
    setGromzoAgentDepsForTest(null)
    vi.useRealTimers()
  })

  it('switched off: a stopped agent stays stopped', async () => {
    h.state = 'stopped'
    expect(await afterSwitch(false)).toEqual([])
  })

  it('switched off: a running agent restarts once', async () => {
    expect(await afterSwitch(false)).toEqual(['zara'])
  })

  it('switched off: an agent that stopped while mxd reloaded is not started', async () => {
    h.onStatus = () => { h.state = 'stopped' }
    expect(await afterSwitch(false)).toEqual([])
  })

  it('switched off: an unreachable machine says nothing about the agent, so the restart is tried as before', async () => {
    h.state = 'unreachable'
    expect(await afterSwitch(false)).toEqual(['zara'])
  })

  it('switched on: a stopped agent starts, as before', async () => {
    h.state = 'stopped'
    expect(await afterSwitch(true)).toEqual(['zara'])
  })
})
