// QUOTAROTGROUP1223: agents on one token plan are decided together. The decision side, on the whole sub-agent stage
// (runSubAgentRotation) with every IO injected: who is a group, which plan can take it, what keeps it where it is, and
// what an open move asks for in the next tick. The executor has its own file.
import { describe, it, expect } from 'vitest'
import { runSubAgentRotation, SUBAGENT_QUIET_PROBE_MS } from '../claude-plan-subagent-rotation.js'
import { pickGroupTarget, planTakenBy, sharedPlanGroups } from '../claude-plan-group-rotation.js'
import type { ProbeResult } from '../claude-plan-usage-probe.js'
import type { ClaudePlan } from '../web/claude-plans.js'
import type { ClaudePlansState, GroupMoveRecord } from '../web/claude-plans-state.js'
import { MAIN_ROTATION_MIN_GAP_MS } from '../web/claude-rotation-lock.js'

const NOW = Date.UTC(2026, 11, 23, 9, 0, 0)
const SEC = Math.floor(NOW / 1000)
const MAIN = 'marveen'
const plan = (id: string, over: Partial<ClaudePlan> = {}): ClaudePlan =>
  ({ id, label: `L-${id}`, tokenSecretId: `S-${id}`, planType: 'team', channelsAllowed: true, ...over })
const week = (pct: number, days = 3): ProbeResult => ({
  ok: true, httpStatus: 200,
  usage: { fiveHour: null, sevenDay: { usedPercent: pct, resetsAt: SEC + days * 86_400, status: pct >= 100 ? 'rejected' : 'allowed' }, overallStatus: 'allowed', representativeClaim: null },
}) as ProbeResult
const both = (five: number, seven: number): ProbeResult => ({
  ok: true, httpStatus: 200,
  usage: {
    fiveHour: { usedPercent: five, resetsAt: SEC + 3 * 3600, status: 'allowed' },
    sevenDay: { usedPercent: seven, resetsAt: SEC + 3 * 86_400, status: 'allowed' }, overallStatus: 'allowed', representativeClaim: null,
  },
}) as ProbeResult
const NETWORK = { ok: false, error: 'network', message: 'x' } as ProbeResult

interface World {
  plans?: ClaudePlan[]
  agents: Record<string, string | null>
  stopped?: string[]
  unreadable?: string[]
  /** On an API key of their own: no plan token for them. */
  ownKey?: string[]
  /** Measuring this plan throws. */
  broken?: string
  answers: Record<string, ProbeResult>
  mainPlan?: string | null
  state?: Partial<ClaudePlansState>
  nowMs?: number
}
async function tick(w: World) {
  const probes: string[] = []
  const warns: string[] = []
  const plans = w.plans ?? ['a', 'b', 'c'].map((id) => plan(id))
  const mainPlan = w.mainPlan ?? null
  const r = await runSubAgentRotation({
    plans, mainAgentId: MAIN, mainPlanId: mainPlan, nowMs: w.nowMs ?? NOW,
    state: { activePlanByAgent: mainPlan ? { [MAIN]: mainPlan } : {}, plans: {}, ...w.state },
    deps: {
      listAgents: () => Object.keys(w.agents), planOf: (n) => (w.unreadable?.includes(n) ? null : w.agents[n]),
      configUnreadable: (n) => !!w.unreadable?.includes(n), isRemote: () => false, isRunning: (n) => !w.stopped?.includes(n),
      takesPlanToken: (n) => !w.ownKey?.includes(n), readToken: (s) => s, paneIdleSamples: async () => [true], warn: (l) => { warns.push(l) },
      probe: async (t) => { const id = t.slice(2); if (w.broken === id) throw new Error('x'); probes.push(id); return w.answers[id] ?? week(10) },
    },
  })
  return { ...r, probes, warns }
}
const fleet = (n: number, planId = 'a') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${String(i + 1).padStart(2, '0')}`, planId]))
const move = (over: Partial<GroupMoveRecord> = {}): GroupMoveRecord =>
  ({ from: 'a', target: 'b', startedAt: NOW - 600_000, expiresAt: NOW + 3_600_000, phase: 'bulk', deferrals: 1, fails: 0, members: { s01: 'moved', s02: 'waiting' }, ...over })

describe('a group switches as one (QUOTAROTGROUP1223)', () => {
  it.each([['weekly window only', week(95)], ['with a 5h window', both(95, 40)]])('the main agent and 14 sub-agents on one plan: one line, all fifteen, %s', async (_l, pressed) => {
    const r = await tick({ agents: fleet(14), mainPlan: 'a', answers: { a: pressed, b: week(40), c: week(60) } })
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatch(new RegExp(`^GROUP_ROTATE from=a target=b members=${Object.keys(fleet(14)).join(',')} main=yes spent=no currentLabel=L-a currentPct=95 `))
    expect(r.mainHandled).toBe(true)
    expect([...r.groupTargets]).toEqual(['b'])
  })

  it('measures the shared plan once and each possible target once', async () => {
    const r = await tick({ agents: fleet(14), mainPlan: 'a', answers: { a: week(95), b: week(40), c: week(60) } })
    expect([...r.probes].sort()).toEqual(['a', 'b', 'c'])
  })

  it('a calm group costs one measurement and says nothing; without the main agent a fresh reading is reused', async () => {
    const calm = await tick({ agents: fleet(3), mainPlan: 'a', answers: { a: week(50) } })
    expect([calm.lines, calm.probes, calm.mainHandled]).toEqual([[], ['a'], true])
    const again = await tick({ agents: fleet(3), answers: { a: week(50) }, state: { plans: calm.state.plans }, nowMs: NOW + SUBAGENT_QUIET_PROBE_MS - 1 })
    expect([again.lines, again.probes]).toEqual([[], []])
    // The main agent's own check measures its plan in every tick, so its group does too.
    const withMain = await tick({ agents: fleet(3), mainPlan: 'a', answers: { a: week(50) }, state: { plans: calm.state.plans }, nowMs: NOW + SUBAGENT_QUIET_PROBE_MS - 1 })
    expect(withMain.probes).toEqual(['a'])
  })

  it('an agent alone on its plan keeps the old rule and the old line, the main agent included', async () => {
    const r = await tick({ agents: { iris: 'a', off: 'a' }, stopped: ['off'], mainPlan: 'c', answers: { a: week(95), b: week(40) } })
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatch(/^SUBAGENT_ROTATE agent=iris target=b /)
    expect(r.mainHandled).toBe(false)
  })

  it('two groups in one tick never get the same plan, nor does an agent on its own', async () => {
    const plans = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => plan(id))
    const r = await tick({ plans, agents: { s1: 'a', s2: 'a', s3: 'b', s4: 'b', solo: 'c' }, answers: { a: week(95), b: week(95), c: week(95), d: week(10), e: week(20), f: week(30) } })
    expect(r.lines.map((l) => [l.split(' ')[0], /target=(\S+)/.exec(l)?.[1]])).toEqual([['GROUP_ROTATE', 'd'], ['GROUP_ROTATE', 'e'], ['SUBAGENT_ROTATE', 'f']])
  })

  it('one group that cannot be decided does not take the others with it', async () => {
    const r = await tick({ plans: ['a', 'b', 'c'].map((id) => plan(id)), agents: { s1: 'a', s2: 'a', s3: 'b', s4: 'b' }, broken: 'a', answers: { b: week(95), c: week(10) } })
    expect(r.lines).toEqual([expect.stringMatching(/^GROUP_ROTATE from=b target=c /)])
    expect(r.warns).toEqual([expect.stringContaining('group on plan=a skipped')])
  })

  it('the main agent on no plan of its own is no member, and its recorded plan is no target', async () => {
    const r = await tick({ agents: fleet(2), mainPlan: null, state: { activePlanByAgent: { [MAIN]: 'b' } }, answers: { a: week(95), b: week(1), c: week(50) } })
    expect(r.lines[0]).toMatch(/^GROUP_ROTATE from=a target=c .* main=no /)
    expect(r.mainHandled).toBe(false)
  })
})

describe('which plan can take a group', () => {
  const due = { a: week(95) }
  it('the most free quota wins, not the soonest reset', async () => {
    const r = await tick({ agents: fleet(2), answers: { ...due, b: week(78, 1), c: week(64, 5) } })
    expect(r.lines[0]).toContain('GROUP_ROTATE from=a target=c ')
  })
  it('only a plan measured successfully in this tick: a failed probe is no target, whatever was known before', async () => {
    const plans = { b: { observedAt: NOW - 60_000, source: 'probe', windows: { seven_day: { usedPercent: 5, resetsAt: SEC + 86_400 } } } }
    const r = await tick({ agents: fleet(2), state: { plans }, answers: { ...due, b: NETWORK, c: week(70) } })
    expect(r.lines[0]).toContain('GROUP_ROTATE from=a target=c ')
    const none = await tick({ agents: fleet(2), state: { plans }, answers: { ...due, b: NETWORK, c: NETWORK } })
    expect(none.lines[0]).toMatch(/^GROUP_NO_ALTERNATIVE from=a /)
  })
  it('a plan read a minute ago is measured again before a group lands on it', async () => {
    const plans = { b: { observedAt: NOW - 60_000, source: 'probe', windows: { seven_day: { usedPercent: 5, resetsAt: SEC + 86_400 } }, lastProbe: { at: NOW - 60_000, ok: true } } }
    const r = await tick({ agents: fleet(2), state: { plans }, answers: { ...due, b: week(92), c: week(70) } })
    expect(r.lines[0]).toContain('target=c ')
  })
  it('an idle plan whose known numbers rule it out is not asked again within the half hour', async () => {
    const seen = (pct: number) => ({ observedAt: NOW - 60_000, source: 'probe', windows: { seven_day: { usedPercent: pct, resetsAt: SEC + 86_400 } }, lastProbe: { at: NOW - 60_000, ok: true } })
    const w = { agents: fleet(2), state: { plans: { b: seen(95), c: seen(88) } }, answers: due }
    const r = await tick(w)
    expect(r.probes).toEqual(['a'])
    const later = await tick({ ...w, nowMs: NOW + 30 * 60_000 })
    expect(later.probes).toEqual(['a', 'b', 'c'])
    expect(later.lines[0]).toContain('GROUP_ROTATE from=a target=b ')
  })
  it.each([
    ['85% of the week used', week(85)], ['80% of five hours used', both(80, 10)],
  ])('%s: no target while the own plan still works, a target once it is spent', async (_l, tight) => {
    const base = { agents: fleet(2), plans: ['a', 'b'].map((id) => plan(id)) }
    expect((await tick({ ...base, answers: { ...due, b: tight } })).lines[0]).toMatch(/^GROUP_NO_ALTERNATIVE .* spent=no /)
    expect((await tick({ ...base, answers: { a: week(100), b: tight } })).lines[0]).toMatch(/^GROUP_ROTATE from=a target=b .* spent=yes /)
  })
  it('a spent group still takes no plan at the switch threshold, and prefers a roomy one', async () => {
    const plans = ['a', 'b'].map((id) => plan(id))
    expect((await tick({ agents: fleet(2), plans, answers: { a: week(100), b: both(92, 10) } })).lines[0]).toMatch(/^GROUP_NO_ALTERNATIVE /)
    const c = (planId: string, freeFivePct: number, freeSevenDayPct: number) => ({ planId, freeFivePct, freeSevenDayPct })
    expect(pickGroupTarget([c('tight', 18, 100), c('roomy', 100, 16)], true)).toBe('roomy')
    expect(pickGroupTarget([c('z', 50, 50), c('y', 50, 50)], false)).toBe('y')
  })
  it('a plan without a token or without channels is no target', async () => {
    const plans = [plan('a'), plan('b', { tokenSecretId: undefined, configDir: '/opt/b' }), plan('c', { channelsAllowed: false })]
    expect((await tick({ plans, agents: fleet(2), answers: due })).lines[0]).toMatch(/^GROUP_NO_ALTERNATIVE /)
  })
})

describe('a plan somebody else is on is not taken', () => {
  const due = { a: week(95), b: week(1), c: week(60) }
  it.each([
    ['a running agent', { agents: { ...fleet(2), solo: 'b' } }],
    ['a stopped agent', { agents: { ...fleet(2), solo: 'b' }, stopped: ['solo'] }],
    ['the main agent', { agents: fleet(2), mainPlan: 'b' }],
    ['the shared fleet token', { agents: fleet(2), state: { fleet: { fleetPlanId: 'b', rotatedAt: NOW, outcome: 'rotated' as const, restarted: [], failed: [], notRunning: [], line: '' } } }],
    ['the open move of another group', { agents: { ...fleet(2), x1: 'c', x2: 'c' }, plans: ['a', 'b', 'c', 'd'].map((id) => plan(id)), state: { groups: { moves: [move({ from: 'c', members: { x1: 'waiting', x2: 'waiting' } })] } } }],
  ] as Array<[string, Partial<World> & Pick<World, 'agents'>]>)('%s', async (_l, w) => {
    const r = await tick({ answers: { ...due, d: week(60) }, ...w })
    const line = r.lines.find((l) => l.startsWith('GROUP_ROTATE'))
    expect(line).toMatch(/ target=[cd] /)
  })
  it('the fleet token\'s plan is no target for an agent on its own either', async () => {
    const r = await tick({ agents: { iris: 'a' }, answers: due, state: { fleet: { fleetPlanId: 'b', rotatedAt: NOW, outcome: 'rotated', restarted: [], failed: [], notRunning: [], line: '' } } })
    expect(r.lines[0]).toMatch(/^SUBAGENT_ROTATE agent=iris target=c /)
  })
  it('an unreadable agent config: the group does not start, and the line names the agent', async () => {
    const r = await tick({ agents: { ...fleet(2), broken: 'b' }, unreadable: ['broken'], answers: due })
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatch(/^GROUP_NO_ALTERNATIVE from=a .* failed=- unreadable=broken /)
    expect(r.probes).toEqual(['a'])
    const calm = await tick({ agents: { ...fleet(2), broken: 'b' }, unreadable: ['broken'], answers: { a: week(20) } })
    expect(calm.lines).toEqual([])
  })
  it('a directory name cannot forge a field in the line', async () => {
    const bad = 'x target=b\nROTATE'
    const r = await tick({ agents: { ...fleet(2), [bad]: null }, unreadable: [bad], answers: due })
    expect(r.lines[0]).toContain('unreadable=x?target?b?ROTATE ')
    expect(r.lines[0]).not.toContain('\n')
  })
  it('planTakenBy names the holder and does not count the group\'s own members', () => {
    const deps = { listAgents: () => ['x', 'y'], planOf: (n: string) => ({ x: 'b', y: 'c' })[n] ?? null }
    const state: ClaudePlansState = { activePlanByAgent: { [MAIN]: 'd' }, plans: {} }
    expect(planTakenBy('b', new Set(['y']), state, MAIN, deps)).toBe('x')
    expect(planTakenBy('b', new Set(['x']), state, MAIN, deps)).toBeNull()
    expect(planTakenBy('d', new Set(['x']), state, MAIN, deps)).toBe(MAIN)
    expect(planTakenBy('d', new Set([MAIN]), state, MAIN, deps)).toBeNull()
  })
})

describe('what keeps a group where it is', () => {
  const due = { a: week(100), b: week(10), c: week(50) }
  it('a target that failed is left out until its time, the next one is taken; the line says which and until when', async () => {
    const until = NOW + 3_000_000
    const next = await tick({ agents: fleet(2), answers: due, state: { groups: { failedTargets: { b: until } } } })
    expect(next.lines[0]).toContain('GROUP_ROTATE from=a target=c ')
    const none = await tick({ agents: fleet(2), plans: ['a', 'b'].map((id) => plan(id)), answers: due, state: { groups: { failedTargets: { b: until } } } })
    expect(none.lines[0]).toMatch(new RegExp(`^GROUP_NO_ALTERNATIVE .* spent=yes failed=b:${until} unreadable=- `))
    expect(none.probes).toEqual(['a'])
    const later = await tick({ agents: fleet(2), answers: due, state: { groups: { failedTargets: { b: NOW } } } })
    expect(later.lines[0]).toContain('target=b ')
  })
  it.each([
    ['a member', { groups: { movedAt: { s02: NOW - MAIN_ROTATION_MIN_GAP_MS + 1 } } }],
    ['the main agent', { backend: { lastRotationAt: NOW - MAIN_ROTATION_MIN_GAP_MS + 1 } }],
  ])('%s switched less than half an hour ago: nobody moves, also when the plan is spent', async (_l, state) => {
    const r = await tick({ agents: fleet(3), mainPlan: 'a', answers: due, state: { activePlanByAgent: { [MAIN]: 'a' }, ...state } })
    expect(r.lines).toEqual([])
    expect(r.warns.join()).toContain('switched too recently')
    const later = await tick({ agents: fleet(3), mainPlan: 'a', answers: due, state: { activePlanByAgent: { [MAIN]: 'a' }, ...state }, nowMs: NOW + 1 })
    expect(later.lines[0]).toMatch(/^GROUP_ROTATE /)
  })
  it('the main agent\'s last switch does not hold a group it is not in', async () => {
    const r = await tick({ agents: fleet(2), answers: due, state: { backend: { lastRotationAt: NOW - 1000 } } })
    expect(r.lines[0]).toMatch(/^GROUP_ROTATE /)
  })
  it('told reasons are kept while the plan asks for a switch, and forgotten once it is calm', async () => {
    const state = { groups: { notices: { a: ['x'], z: ['y'] } } }
    const still = await tick({ agents: fleet(2), plans: ['a', 'b'].map((id) => plan(id)), answers: { a: week(95), b: week(99) }, state })
    expect(still.state.groups?.notices).toEqual({ a: ['x'], z: ['y'] })
    const calm = await tick({ agents: fleet(2), answers: { a: week(10) }, state })
    expect(calm.state.groups?.notices).toEqual({ z: ['y'] })
    const went = await tick({ agents: fleet(2), answers: { a: week(95) }, state })
    expect([went.lines[0].split(' ')[0], went.state.groups?.notices]).toEqual(['GROUP_ROTATE', { z: ['y'] }])
    const blind = await tick({ agents: fleet(2), answers: { a: NETWORK }, state })
    expect(blind.state.groups?.notices).toEqual({ a: ['x'], z: ['y'] })
  })
})

describe('an open move in the next tick', () => {
  const open = (over: Partial<GroupMoveRecord> = {}): Partial<ClaudePlansState> => ({ groups: { moves: [move(over)] } })
  const agents = { s01: 'b', s02: 'a' }
  it('goes on while the target is calm, says whether the old plan is spent', async () => {
    const r = await tick({ agents, answers: { a: week(95), b: week(40) }, state: open() })
    expect(r.lines).toEqual(['GROUP_CONTINUE from=a target=b go=yes spent=no stop=-'])
  })
  it('spent=yes when the plan it leaves has run out', async () => {
    expect((await tick({ agents, answers: { a: week(100), b: week(40) }, state: open() })).lines[0]).toContain('go=yes spent=yes ')
  })
  it('the target reached the threshold itself: stop', async () => {
    expect((await tick({ agents, answers: { a: week(100), b: week(90) }, state: open() })).lines).toEqual(['GROUP_CONTINUE from=a target=b go=no spent=no stop=target-full'])
  })
  it('the target could not be measured: nobody moves in this tick, and the move is not over', async () => {
    expect((await tick({ agents, answers: { b: NETWORK }, state: open() })).lines).toEqual(['GROUP_CONTINUE from=a target=b go=no spent=no stop=-'])
  })
  it('a plan that is no longer registered ends it', async () => {
    expect((await tick({ agents, plans: ['a', 'c'].map((id) => plan(id)), answers: {}, state: open() })).lines[0]).toContain('stop=plan-gone')
  })
  it('one that throws is held alone: its members stay handled, the other move and the other group go on', async () => {
    const plans = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => plan(id))
    const moves = [move({ members: { s01: 'moved', s02: 'waiting', [MAIN]: 'waiting' } }), move({ from: 'c', target: 'd', members: { t1: 'waiting', t2: 'waiting' } })]
    const r = await tick({
      plans, agents: { ...agents, t1: 'c', t2: 'c', u1: 'e', u2: 'e' }, broken: 'b', mainPlan: 'a',
      answers: { a: week(100), c: week(95), d: week(5), e: week(95), f: week(5) }, state: { activePlanByAgent: { [MAIN]: 'a' }, groups: { moves } },
    })
    expect(r.lines).toEqual([
      'GROUP_CONTINUE from=a target=b go=no spent=no stop=-', 'GROUP_CONTINUE from=c target=d go=yes spent=no stop=-',
      expect.stringMatching(/^GROUP_ROTATE from=e target=f members=u1,u2 /),
    ])
    expect(r.mainHandled).toBe(true)
    expect(r.warns).toContain('claude-plan-rotate-check: group move a -> b held: Error')
  })
  it('the main agent in the move is not decided about elsewhere; a newcomer on the old plan decides for itself', async () => {
    const r = await tick({ agents: { ...agents, late: 'a' }, mainPlan: 'a', answers: { a: week(95), b: week(40), c: week(5) }, state: { activePlanByAgent: { [MAIN]: 'a' }, ...open({ members: { s01: 'moved', s02: 'waiting', [MAIN]: 'waiting' } }) } })
    expect(r.mainHandled).toBe(true)
    expect(r.lines).toHaveLength(2)
    expect(r.lines[1]).toMatch(/^SUBAGENT_ROTATE agent=late target=c /)
  })
})

describe('an agent that takes no plan token', () => {
  it('is no member and gets no line; with nobody else on the plan the main agent decides for itself', async () => {
    const state = { activePlanByAgent: { [MAIN]: 'a' } }
    const group = await tick({ agents: fleet(3), ownKey: ['s02'], mainPlan: 'a', answers: { a: week(95) }, state })
    expect(group.lines).toEqual([expect.stringContaining(' members=s01,s03 main=yes ')])
    const alone = await tick({ agents: fleet(1), ownKey: ['s01'], mainPlan: 'a', answers: { a: week(95) }, state })
    expect([alone.lines, alone.probes, alone.mainHandled]).toEqual([[], [], false])
  })
  it('its plan stays reserved', async () => {
    const r = await tick({ agents: { ...fleet(2), own: 'b' }, ownKey: ['own'], answers: { a: week(95), b: week(1), c: week(50) } })
    expect(r.lines[0]).toContain(' target=c ')
  })
})

describe('sharedPlanGroups', () => {
  it('two on one plan is a group, the main agent counts, one alone is not', () => {
    const m = (name: string, id: string) => ({ name, plan: plan(id) })
    expect(sharedPlanGroups([m('x', 'a'), m('y', 'a'), m('z', 'b')], null).map((g) => [g.plan.id, g.agents, g.main])).toEqual([['a', ['x', 'y'], false]])
    expect(sharedPlanGroups([m('z', 'b')], 'b').map((g) => [g.plan.id, g.agents, g.main])).toEqual([['b', ['z'], true]])
    expect(sharedPlanGroups([m('z', 'b')], 'a')).toEqual([])
  })
})
