// Wiring of runRotateCheck() (the body of scripts/claude-plan-rotate-check.ts):
// does the heartbeat actually call the idle-plan probe, only when allowed
// (CLAUDE_PLAN_USAGE_REFRESH=1), only with 2+ plans, and only while the active
// plan is near a limit (IDLE_PROBE_GATE) -- and then BEFORE the decision? The probe itself, the
// vault, settings, the state side-car and usage-collect.py are all mocked --
// no network, no fs, no child process. selectPlansToProbe stays real, so the
// "2+ plans" rule is the production one, not a test double.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ClaudePlan } from '../web/claude-plans.js'
import type { ClaudePlansState } from '../web/claude-plans-state.js'

let plans: ClaudePlan[] = []
let state: ClaudePlansState = { activePlanByAgent: {}, plans: {} }
const settings = new Map<string, string>()

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'marveen',
}))
vi.mock('../settings-store.js', () => ({
  // MAIN_AGENT_CONFIG_DIR is a string setting whose real default is ''; every
  // other key here is a boolean defaulting to '0'.
  getEffectiveSettingValue: (k: string) => settings.get(k) ?? (k === 'MAIN_AGENT_CONFIG_DIR' ? '' : '0'),
}))
vi.mock('../web/vault.js', () => ({ getSecret: (id: string) => `token-for-${id}` }))
// SUBPLANTOKEN1110: the token plans a sub-agent runs on (claude-plans.ts subAgentTokenPlanIds), set per test.
let reserved = new Set<string>()
const reservedCalls: ClaudePlan[][] = []
// PLANROTATEDEADLOCK1115 PR1: readClaudePlans throws from its Nth call on (0 = never), to reach the step after a
// line was already emitted.
let readPlansThrowFrom = 0
let readPlansCalls = 0
vi.mock('../web/claude-plans.js', () => ({
  readClaudePlans: () => {
    readPlansCalls++
    if (readPlansThrowFrom > 0 && readPlansCalls >= readPlansThrowFrom) throw new Error('plans unreadable')
    return plans
  },
  subAgentTokenPlanIds: (p: ClaudePlan[]) => { reservedCalls.push(p); return reserved },
}))
// SUBPLANTOKEN1110 2nd PR: the sub-agent stage's wiring (its logic: claude-plan-subagent-rotation.test.ts).
let subStageLines: string[] = []
let subStageThrows = false
let subStageMore: { mainHandled?: boolean; groupTargets?: Set<string>; state?: Partial<ClaudePlansState>; during?: () => void } = {}
const subStage = vi.fn(async (_plans: ClaudePlan[], st: ClaudePlansState, _now: number, _mainPlanId: string | null) => {
  if (subStageThrows) throw new Error('boom')
  subStageMore.during?.()
  return { lines: subStageLines, state: { ...st, ...subStageMore.state }, mainHandled: !!subStageMore.mainHandled, groupTargets: subStageMore.groupTargets ?? new Set<string>() }
})
vi.mock('../web/claude-plan-subagent-wiring.js', () => ({
  runSubAgentStage: (p: ClaudePlan[], s: ClaudePlansState, n: number, m: string | null) => subStage(p, s, n, m),
}))
vi.mock('../web/claude-plans-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/claude-plans-state.js')>()
  return {
    ...actual,
    readClaudePlansState: () => state,
    writeClaudePlansState: (next: ClaudePlansState) => { state = next },
  }
})

const probeMock = vi.fn(async (_token: string) => ({ ok: false as const, error: 'network' as const, message: 'mocked' }))
vi.mock('../claude-plan-usage-probe.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../claude-plan-usage-probe.js')>()
  return { ...actual, probePlanUsage: (token: string) => probeMock(token) }
})

// usage-collect.py: returns `usageJson` (the active plan's windows) or throws
// when it is null.
let usageJson: string | null = null
let usageCollectCalls = 0
let usageCollectArgs: string[] = []
vi.mock('node:child_process', () => ({
  execFileSync: (_file: string, args: string[]) => {
    usageCollectCalls++
    usageCollectArgs = args
    if (usageJson === null) throw new Error('usage-collect mocked out')
    return usageJson
  },
}))
function activeUsage(fivePct: number, sevenPct?: number): string {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600
  return JSON.stringify({
    generated_at: new Date().toISOString(),
    claude: {
      source: 'authoritative',
      windows: {
        five_hour: { used_percent: fivePct, resets_at: resetsAt },
        ...(sevenPct !== undefined ? { seven_day: { used_percent: sevenPct, resets_at: resetsAt + 3 * 86400 } } : {}),
      },
    },
  })
}

const { runRotateCheck, rotateCheckOnce, rotationActionFromLine } = await import('../claude-plan-rotate-check-run.js')
const { IDLE_PROBE_GATE, ROTATION_GATE } = await import('../claude-plan-rotation.js')
const { getSettingDefinition } = await import('../config-registry.js')

function tokenPlan(id: string): ClaudePlan {
  return { id, label: id, tokenSecretId: `claude-plan-token-${id}`, planType: 'personal', channelsAllowed: true }
}

beforeEach(() => {
  readPlansThrowFrom = 0
  readPlansCalls = 0
  reserved = new Set<string>()
  reservedCalls.length = 0
  subStageLines = []
  subStageThrows = false
  subStageMore = {}
  subStage.mockClear()
  probeMock.mockReset()
  probeMock.mockImplementation(async () => ({ ok: false as const, error: 'network' as const, message: 'mocked' }))
  usageCollectCalls = 0
  settings.clear()
  state = { activePlanByAgent: { marveen: 'a' }, plans: {} }
  // Near a limit by default, so the gating tests below isolate their own rule.
  usageJson = activeUsage(IDLE_PROBE_GATE.fiveHourPercent)
  // Rotation on, main agent NOT isolated: the probe-wiring tests below then
  // read usage-collect for the active plan and isolate the idle-probe rules.
  // With rotation off the tick does nothing at all (see the rotation-off block).
  settings.set('CLAUDE_ROTATION_ENABLED', '1')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('runRotateCheck -> idle-plan probe wiring', () => {
  it('opted in, 2+ plans: probes the idle token plan (never the active one)', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    await runRotateCheck()
    expect(probeMock).toHaveBeenCalledTimes(1)
    expect(probeMock).toHaveBeenCalledWith('token-for-claude-plan-token-b')
    // ...and the outcome is recorded against that plan.
    expect(state.plans.b?.lastProbe).toMatchObject({ ok: false, error: 'network' })
  })

  it('opted in, a single plan: no probe at all', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a')]
    state = { activePlanByAgent: {}, plans: {} }
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('flag off: no idle probe, even with 2+ plans, rotation on and the active plan near its limit', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '0')
    settings.set('CLAUDE_ROTATION_ENABLED', '1')
    settings.set('MAIN_AGENT_ISOLATED_CONFIG', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    probeReturns({ a: ROTATION_GATE.switchAtPercent })
    await runRotateCheck()
    // The active plan's own reading is not an idle probe; b must stay untouched.
    expect(probeMock).not.toHaveBeenCalledWith('token-for-claude-plan-token-b')
  })

  it('active plan healthy: zero probes', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
    usageJson = activeUsage(IDLE_PROBE_GATE.fiveHourPercent - 1, IDLE_PROBE_GATE.sevenDayPercent - 1)
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('active plan near the weekly limit only: probes', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    usageJson = activeUsage(10, IDLE_PROBE_GATE.sevenDayPercent)
    await runRotateCheck()
    expect(probeMock).toHaveBeenCalledTimes(1)
  })

  it("asks the collector for the host's own login, whatever the main agent spends (QUOTAAUTHHOST1222)", async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    usageJson = activeUsage(10)
    await runRotateCheck()
    expect(usageCollectArgs.slice(1)).toEqual(['--json', '--host-login'])
  })

  it('usage-collect failed: no probe (not knowing is no reason to spend quota)', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    usageJson = null
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('active plan near the limit: idle plans probed BEFORE the decision, which ranks on the fresh numbers', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
    // Stale knowledge says b is the emptier plan; the live probe says b is
    // exhausted and c is nearly empty. Only a probe that ran BEFORE the
    // decision can make it pick c.
    state = {
      activePlanByAgent: { marveen: 'a' },
      plans: { b: fiveHourObs(5), c: fiveHourObs(60) },
    } as ClaudePlansState
    const order: string[] = []
    probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 100, c: 3 }, order)
    const logs = captureLogs(order)
    await runRotateCheck()
    expect(probeMock).toHaveBeenCalledTimes(3)
    expect(order.slice(0, 3).every((o) => o.startsWith('probe:'))).toBe(true)
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=c '))).toBe(true)
  })

  it('the Settings description names the thresholds IDLE_PROBE_GATE actually uses, and defaults on', () => {
    const def = getSettingDefinition('CLAUDE_PLAN_USAGE_REFRESH')!
    expect(def.default).toBe('1')
    expect(def.description).toContain(`${IDLE_PROBE_GATE.fiveHourPercent}%`)
    expect(def.description).toContain(`${IDLE_PROBE_GATE.sevenDayPercent}%`)
  })
})

const nowS = () => Math.floor(Date.now() / 1000)
function fiveHourObs(pct: number) {
  return { observedAt: 0, source: 'probe', windows: { five_hour: { usedPercent: pct, resetsAt: nowS() + 3600 } } }
}
function configDirPlan(id: string): ClaudePlan {
  return { id, label: id, configDir: `/opt/claude-${id}`, planType: 'personal', channelsAllowed: true }
}
function rotationOn(): void {
  settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
  settings.set('CLAUDE_ROTATION_ENABLED', '1')
  settings.set('MAIN_AGENT_ISOLATED_CONFIG', '1')
}
/** Probe answers per plan id (5h used %, 100 = rejected). */
function probeReturns(pctByPlan: Record<string, number>, order?: string[]): void {
  probeMock.mockImplementation(async (token: string) => {
    order?.push(`probe:${token}`)
    const id = token.replace('token-for-claude-plan-token-', '')
    const pct = pctByPlan[id] ?? 0
    return {
      ok: true,
      httpStatus: 200,
      usage: {
        fiveHour: { usedPercent: pct, resetsAt: nowS() + 3 * 3600, status: pct >= 100 ? 'rejected' : 'allowed' },
        sevenDay: null,
        overallStatus: null,
        representativeClaim: null,
      },
    } as never
  })
}
function captureLogs(order?: string[]): string[] {
  const logs: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); order?.push('decision') })
  return logs
}

// Measured live 2026-09-26: usage-collect.py reads the HOST login, not the
// active token plan's account, and the heartbeat decided on the wrong numbers.
describe('runRotateCheck -> the active plan is read from the right account', () => {
  it('active token plan: its own probe says 5h exhausted, usage-collect says 0% -> ROTATE', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    probeReturns({ a: 100, b: 0 })
    usageJson = activeUsage(0, 0)
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=b '))).toBe(true)
    expect(usageCollectCalls).toBe(0)
    expect(probeMock).toHaveBeenCalledWith('token-for-claude-plan-token-a')
  })

  it('mirror: probe says 0%, usage-collect says 100% -> quiet', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    probeReturns({ a: 0, b: 0 })
    usageJson = activeUsage(100, 100)
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs).toEqual([])
    expect(usageCollectCalls).toBe(0)
    // Recorded as the active plan's observation.
    expect(state.plans.a?.windows.five_hour?.usedPercent).toBe(0)
  })

  it('a failed active probe stays silent; it never falls back to usage-collect', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    usageJson = activeUsage(100, 100)
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs).toEqual([])
    expect(usageCollectCalls).toBe(0)
    expect(state.plans.a?.lastProbe).toMatchObject({ ok: false, error: 'network' })
  })

  it('the active plan is probed every tick, even right after a probe (idle throttles do not apply)', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    state = {
      activePlanByAgent: { marveen: 'a' },
      plans: { a: { ...fiveHourObs(10), lastProbe: { at: Date.now(), ok: true } } },
    } as ClaudePlansState
    probeReturns({ a: 10 })
    await runRotateCheck()
    expect(probeMock).toHaveBeenCalledWith('token-for-claude-plan-token-a')
  })

  it('configDir-mode active plan: usage-collect is the input, the active plan is not probed', async () => {
    rotationOn()
    plans = [configDirPlan('a'), tokenPlan('b')]
    probeReturns({ b: 0 })
    usageJson = activeUsage(100)
    const logs = captureLogs()
    await runRotateCheck()
    expect(usageCollectCalls).toBe(1)
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=b '))).toBe(true)
    expect(probeMock).not.toHaveBeenCalledWith('token-for-claude-plan-token-a')
  })

  it('main agent not isolated: the recorded token plan is not in effect, usage-collect is read', async () => {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    usageJson = activeUsage(10)
    await runRotateCheck()
    expect(usageCollectCalls).toBe(1)
    expect(probeMock).not.toHaveBeenCalled()
  })
})

// PR #1602 review: with rotation off, a leftover heartbeat task made one live
// probe per tick with the active plan's token (probeActivePlan ran before the
// CLAUDE_ROTATION_ENABLED return). Rotation off must be a fully quiet tick.
describe('runRotateCheck -> rotation off is quiet', () => {
  function rotationOffButEverythingElseOn(): void {
    settings.set('CLAUDE_PLAN_USAGE_REFRESH', '1')
    settings.set('CLAUDE_ROTATION_ENABLED', '0')
    settings.set('MAIN_AGENT_ISOLATED_CONFIG', '1')
  }

  it('isolated main agent on a token plan that is over the limit: no probe, no ROTATE, no usage-collect', async () => {
    rotationOffButEverythingElseOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    // Would rotate a -> b if anything ran: a is exhausted, b is empty.
    probeReturns({ a: 100, b: 0 })
    usageJson = activeUsage(100, 100)
    const logs = captureLogs()
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalled()
    expect(logs.some((l) => l.startsWith('ROTATE ') || l.startsWith('NO_ALTERNATIVE '))).toBe(false)
    expect(usageCollectCalls).toBe(0)
  })

  it('not isolated, near the limit with 2+ plans: no idle probe, no usage-collect', async () => {
    rotationOffButEverythingElseOn()
    settings.set('MAIN_AGENT_ISOLATED_CONFIG', '0')
    plans = [tokenPlan('a'), tokenPlan('b')]
    usageJson = activeUsage(100, 100)
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalled()
    expect(usageCollectCalls).toBe(0)
  })

  it('the unset default (no override at all) is off too', async () => {
    settings.clear()
    settings.set('MAIN_AGENT_ISOLATED_CONFIG', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    probeReturns({ a: 100, b: 0 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })
})


describe('SUBPLANTOKEN1110: a token plan a sub-agent runs on is neither probed as idle nor a rotation target', () => {
  it('without the reservation the emptiest plan b wins (the baseline)', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
    state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState
    probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 2, c: 40 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=b '))).toBe(true)
  })

  it('b reserved by a sub-agent: b is not probed, and the main agent rotates to c, not b', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
    state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState
    reserved = new Set(['b'])
    probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 2, c: 40 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(probeMock).not.toHaveBeenCalledWith('token-for-claude-plan-token-b')
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=c '))).toBe(true)
    expect(logs.some((l) => l.includes('target=b '))).toBe(false)
    // Both the probe pass and the decision asked for the set, with the current plan list.
    expect(reservedCalls.length).toBeGreaterThanOrEqual(2)
    expect(reservedCalls.every((p) => p.map((x) => x.id).join() === 'a,b,c')).toBe(true)
  })

  it('every other plan reserved: no ROTATE onto a sub-agent plan (NO_ALTERNATIVE)', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    state = { activePlanByAgent: { marveen: 'a' }, plans: { b: fiveHourObs(1) } } as ClaudePlansState
    reserved = new Set(['b'])
    probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 1 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE '))).toBe(false)
  })
})

describe('SUBPLANTOKEN1110 2nd PR: the sub-agent stage in the tick', () => {
  it('no sub-agent on a token plan: the stage (and the launcher wiring) is never loaded', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    await runRotateCheck()
    expect(subStage).not.toHaveBeenCalled()
  })

  it('its lines are printed BEFORE the main agent\'s ROTATE (which restarts the session reading them)', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
    state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState
    reserved = new Set(['b'])
    subStageLines = ['SUBAGENT_ROTATE agent=iris target=x targetLabel=x currentLabel=b currentPct=95 resetsInMin=10 trigger=5h']
    probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 2, c: 40 })
    const logs = captureLogs()
    await runRotateCheck()
    const sub = logs.findIndex((l) => l.startsWith('SUBAGENT_ROTATE '))
    const main = logs.findIndex((l) => l.startsWith('ROTATE '))
    expect(sub).toBeGreaterThan(-1)
    expect(main).toBeGreaterThan(sub)
  })

  it('runs even when the main agent\'s own preconditions stop its part (not isolated, usage-collect failing)', async () => {
    settings.set('CLAUDE_ROTATION_ENABLED', '1')
    plans = [tokenPlan('a'), tokenPlan('b')]
    reserved = new Set(['b'])
    usageJson = null
    subStageLines = ['SUBAGENT_NO_ALTERNATIVE agent=iris currentLabel=b currentPct=97 resetsInMin=10 trigger=5h']
    const logs = captureLogs()
    await runRotateCheck()
    expect(subStage).toHaveBeenCalledTimes(1)
    expect(logs).toContain(subStageLines[0])
  })

  describe('a group with the main agent in it (QUOTAROTGROUP1223)', () => {
    const pressed = () => {
      rotationOn()
      plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
      state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState
      reserved = new Set(['a'])
      probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 2, c: 40 })
    }
    it('the stage is told which plan the main agent runs on, null when it runs on none', async () => {
      pressed()
      await runRotateCheck()
      expect(subStage.mock.calls[0][3]).toBe('a')
      settings.set('MAIN_AGENT_ISOLATED_CONFIG', '0')
      await runRotateCheck()
      expect(subStage.mock.calls[1][3]).toBeNull()
    })
    it('the stage answered for the main agent: no second measurement and no line of its own', async () => {
      pressed()
      subStageMore = { mainHandled: true }
      probeMock.mockClear()
      const logs = captureLogs()
      await runRotateCheck()
      expect(logs).toEqual([])
      expect(probeMock).not.toHaveBeenCalled()
    })
    it('a plan given to a group in this tick is no target for the main agent', async () => {
      pressed()
      subStageMore = { groupTargets: new Set(['b']) }
      const logs = captureLogs()
      await runRotateCheck()
      expect(logs.find((l) => l.startsWith('ROTATE '))).toContain('target=c ')
    })
    it('the check never writes the record of a move: what the executor wrote meanwhile stays, the notices are the stage\'s', async () => {
      pressed()
      const move = { from: 'a', target: 'b', startedAt: 1, expiresAt: 2, phase: 'bulk' as const, deferrals: 0, fails: 0, members: { iris: 'moved' as const } }
      const old = { ...move, members: { iris: 'waiting' as const } }
      state = { ...state, groups: { moves: [old], notices: { a: ['x'] } } }
      subStageMore = {
        state: { groups: { moves: [old], failedTargets: { z: 1 } } },
        during: () => { state = { ...state, groups: { moves: [move], movedAt: { iris: 5 }, failedMembers: { zara: 7 }, notices: { a: ['x'] } } } },
      }
      await runRotateCheck()
      expect(state.groups).toEqual({ moves: [move], movedAt: { iris: 5 }, failedMembers: { zara: 7 } })
    })
    it.each([
      ['the main agent is in an open move: no decision about it', ['iris', 'marveen'], 60_000, null],
      ['an open move without the main agent: it decides, but not for that move\'s target', ['iris', 'zara'], 60_000, 'c'],
      ['a move past its time holds nobody', ['iris', 'marveen'], -1, 'b'],
    ] as Array<[string, string[], number, string | null]>)('the stage fails, %s', async (_l, members, left, target) => {
      pressed()
      subStageThrows = true
      const move = { from: 'a', target: 'b', startedAt: 1, expiresAt: Date.now() + left, phase: 'probe' as const, deferrals: 0, fails: 0, members: Object.fromEntries(members.map((m) => [m, 'waiting' as const])) }
      state = { ...state, groups: { moves: [move] } }
      const logs = captureLogs()
      await runRotateCheck()
      expect(logs.filter((l) => l.startsWith('ROTATE ')).map((l) => / target=(\S+)/.exec(l)?.[1] ?? null)).toEqual(target ? [target] : [])
    })
  })

  it('a failing stage never takes the main agent\'s part down', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    reserved = new Set(['x'])
    subStageThrows = true
    probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 2 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=b '))).toBe(true)
  })

  it('rotation off: no stage', async () => {
    settings.set('CLAUDE_ROTATION_ENABLED', '0')
    plans = [tokenPlan('a'), tokenPlan('b')]
    reserved = new Set(['b'])
    await runRotateCheck()
    expect(subStage).not.toHaveBeenCalled()
  })
})

// PLANROTATEDEADLOCK1115 PR1 (P1): the check returns actions; the script prints exactly the same lines, in the same
// order, at the same moment (the tests above, unchanged, pin the lines themselves on every branch).
describe('rotateCheckOnce: the same lines as actions (PLANROTATEDEADLOCK1115 P1)', () => {
  async function bothWays(setup: () => void) {
    setup()
    const snapshot = JSON.stringify(state)
    const logs = captureLogs()
    await runRotateCheck()
    const printed = [...logs]
    state = JSON.parse(snapshot)
    setup()
    const streamed: string[] = []
    const actions = await rotateCheckOnce({ onAction: (a) => streamed.push(a.line) })
    return { printed, lines: actions.map((a) => a.line), streamed, actions }
  }

  it('sub-agent lines then a main ROTATE: printed lines == action lines == streamed lines, same order', async () => {
    const r = await bothWays(() => {
      rotationOn()
      plans = [tokenPlan('a'), tokenPlan('b'), tokenPlan('c')]
      state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState
      reserved = new Set(['b'])
      subStageLines = ['SUBAGENT_ROTATE agent=iris target=x targetLabel=x currentLabel=b currentPct=95 resetsInMin=10 trigger=5h']
      probeReturns({ a: ROTATION_GATE.switchAtPercent + 5, b: 2, c: 40 })
    })
    expect(r.printed.length).toBe(2)
    expect(r.lines).toEqual(r.printed)
    expect(r.streamed).toEqual(r.printed)
    expect(r.actions.map((a) => a.kind)).toEqual(['SUBAGENT_ROTATE', 'ROTATE'])
    expect(r.actions[1].fields).toMatchObject({ agent: 'marveen', target: 'c' })
  })

  it('a quiet tick: no line printed, no action', async () => {
    const r = await bothWays(() => {
      rotationOn()
      plans = [tokenPlan('a'), tokenPlan('b')]
      probeReturns({ a: 0, b: 0 })
    })
    expect(r.printed).toEqual([])
    expect(r.lines).toEqual([])
  })

  it('a line emitted before a later step throws is still printed (as when it was printed in place)', async () => {
    rotationOn()
    plans = [tokenPlan('a'), tokenPlan('b')]
    reserved = new Set(['b'])
    subStageLines = ['SUBAGENT_NO_ALTERNATIVE agent=iris currentLabel=b currentPct=99 resetsInMin=10 trigger=5h']
    // Call 1 is the sub-agent stage's own read; the main agent's read (call 2) throws, outside any try.
    readPlansThrowFrom = 2
    const logs = captureLogs()
    await expect(runRotateCheck()).rejects.toThrow('plans unreadable')
    expect(logs).toEqual(['SUBAGENT_NO_ALTERNATIVE agent=iris currentLabel=b currentPct=99 resetsInMin=10 trigger=5h'])
  })

  it('rotationActionFromLine: kind is the first word, fields the key=value pairs, line unchanged', () => {
    const line = 'ROTATE agent=marveen target=b targetLabel=b currentLabel=a currentPct=97 resetsInMin=30 trigger=5h'
    const a = rotationActionFromLine(line)
    expect(a.kind).toBe('ROTATE')
    expect(a.line).toBe(line)
    expect(a.fields).toMatchObject({ agent: 'marveen', target: 'b', trigger: '5h', currentPct: '97' })
  })
})

// PLANROTATEDEADLOCK1115 P4 (Samu 79317): the active token plan's probe answers 429 without a 5h window.
describe('the active plan answers 429 (PLANROTATEDEADLOCK1115 P4)', () => {
  function active429(extra: Record<string, unknown>): void {
    probeMock.mockImplementation(async (token: string) => {
      if (token.endsWith('-a')) return { ok: false, error: 'rate_limited', message: 'm', httpStatus: 429, ...extra } as never
      return { ok: true, httpStatus: 200, usage: { fiveHour: { usedPercent: 0, resetsAt: nowS() + 3600, status: 'allowed' }, sevenDay: null, overallStatus: null, representativeClaim: null } } as never
    })
  }
  const setup = () => { rotationOn(); plans = [tokenPlan('a'), tokenPlan('b')]; state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState }

  it('a single header-less 429 with a short retry-after: no line (a burst), and it is marked for the next tick', async () => {
    setup(); active429({ retryAfterSec: 30 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs).toEqual([])
    expect(state.plans.a?.lastProbe).toMatchObject({ error: 'rate_limited', headerless: true })
  })

  it('the same header-less 429 on the next tick too: ROTATE', async () => {
    setup(); active429({ retryAfterSec: 30 })
    await runRotateCheck()
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE ') && l.includes('target=b '))).toBe(true)
  })

  it('a header-less 429 with retry-after over 5 minutes: ROTATE at once', async () => {
    setup(); active429({ retryAfterSec: 40 * 60 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE '))).toBe(true)
  })

  it('exhausted, but it frees up within ROTATION_GATE.nearResetMs (30 min): the decision waits, as for any window', async () => {
    setup(); active429({ retryAfterSec: 20 * 60 })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs).toEqual([])
  })

  it('unified headers, only the overall status rejected (no 5h window): ROTATE', async () => {
    setup(); active429({ usage: { fiveHour: null, sevenDay: null, overallStatus: 'rejected', representativeClaim: null } })
    const logs = captureLogs()
    await runRotateCheck()
    expect(logs.some((l) => l.startsWith('ROTATE '))).toBe(true)
  })
})

// Dani 79322: the second gate before a ROTATE line (rotation off OR not isolated) had no test with rotation ON.
describe('rotation on, the main agent NOT isolated (Dani 79322)', () => {
  it('2+ plans, the host login near the limit: no ROTATE, no action', async () => {
    settings.set('CLAUDE_ROTATION_ENABLED', '1')
    settings.set('MAIN_AGENT_ISOLATED_CONFIG', '0')
    plans = [tokenPlan('a'), tokenPlan('b')]
    state = { activePlanByAgent: { marveen: 'a' }, plans: {} } as ClaudePlansState
    usageJson = activeUsage(100, 100)
    const actions = await rotateCheckOnce()
    expect(actions).toEqual([])
  })
})

