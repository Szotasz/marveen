// QUOTAROTGROUP1223: a group switch carried out, on the whole chain: the real decision (runSubAgentRotation), the real
// backend tick (runRotationTick) and the real executor. Simulated: the agents' plan fields, the probe, the panes, the
// clock, the owner signal, and the rotation itself, which keeps rotatePlan's rules (compare, write, then restart).
// No network, no tmux, no agent.
import { describe, it, expect } from 'vitest'
import { rotationActionFromLine } from '../claude-plan-rotate-check-run.js'
import { runSubAgentRotation, SUBAGENT_MAX_DEFERRALS } from '../claude-plan-subagent-rotation.js'
import { FAILED_MEMBER_MS, FAILED_TARGET_MS, moveLifetimeMs, type RotateAnswer, type RotateInput } from '../claude-plan-group-executor.js'
import type { ProbeResult } from '../claude-plan-usage-probe.js'
import type { ClaudePlan } from '../web/claude-plans.js'
import type { ClaudePlansState } from '../web/claude-plans-state.js'
import { runRotationTick, clockHHMM, rotationCheckEveryMs } from '../web/claude-rotation-backend.js'
import { groupNoAlternativeText } from '../web/claude-rotation-group-text.js'
import { MAIN_ROTATION_MIN_GAP_MS } from '../web/claude-rotation-lock.js'
import { MAIN_AGENT_ID as MAIN } from '../config.js'

const T0 = Date.UTC(2026, 11, 23, 9, 0, 0)
const TICK = 10 * 60_000
const plan = (id: string): ClaudePlan => ({ id, label: `Plan ${id.toUpperCase()}`, tokenSecretId: `S-${id}`, planType: 'team', channelsAllowed: true })
const DAYS3 = Math.floor(T0 / 1000) + 3 * 86_400
const week = (pct: number): ProbeResult => ({
  ok: true, httpStatus: 200,
  usage: { fiveHour: null, sevenDay: { usedPercent: pct, resetsAt: DAYS3, status: 'allowed' }, overallStatus: 'allowed', representativeClaim: null },
}) as ProbeResult
const five = (pct: number): ProbeResult => ({
  ok: true, httpStatus: 200,
  usage: { fiveHour: { usedPercent: pct, resetsAt: Math.floor(T0 / 1000) + 4 * 3600, status: 'allowed' }, sevenDay: null, overallStatus: 'allowed', representativeClaim: null },
}) as ProbeResult
const SHORT_429 = { ok: false, error: 'rate_limited', message: 'm', httpStatus: 429, retryAfterSec: 30 } as ProbeResult

class World {
  clock = T0
  state: ClaudePlansState = { activePlanByAgent: { [MAIN]: 'a' }, plans: {} }
  answers: Record<string, ProbeResult> = { a: week(95), b: week(20), c: week(50) }
  busy = new Set<string>()
  stopped = new Set<string>()
  unreadable = new Set<string>()
  /** On an API key of their own: the rotation refuses them, as rotatePlan does. */
  ownKey = new Set<string>()
  signals: string[] = []
  rotations: string[] = []
  sleeps: number[] = []
  order: string[] = []
  /** Replaces the outcome of one rotation; runs after the compare, before the write. */
  onRotate: (i: RotateInput) => RotateAnswer | 'throw' | 'no-come-up' | void = () => undefined
  /** Runs before the compare: what a person does between the executor's last look and the write. */
  beforeRotate: (i: RotateInput) => void = () => undefined
  /** Runs when the restart of `agentId` is over. */
  afterRotate: (i: RotateInput) => void = () => undefined

  constructor(public fields: Record<string, string | null>, public plans = ['a', 'b', 'c'].map(plan)) {}

  planOf = (n: string): string | null => (this.unreadable.has(n) ? null : this.fields[n] ?? null)
  current = (n: string): string | null => (n === MAIN ? this.state.activePlanByAgent[MAIN] ?? null : this.planOf(n))

  rotate = async (i: RotateInput): Promise<RotateAnswer> => {
    this.beforeRotate(i)
    if (this.ownKey.has(i.agentId)) return { status: 409, payload: { error: 'own API key' } }
    const target = this.plans.find((p) => p.id === i.targetPlanId)
    if (!target?.channelsAllowed && !i.restore) return { status: 400, payload: { error: 'no rotation target' } }
    if (i.expectPlanId !== undefined && this.current(i.agentId) !== i.expectPlanId) return { status: 409, payload: { error: 'changed', code: 'plan_changed' } }
    const special = this.onRotate(i)
    if (special === 'throw') throw new Error('corrupt')
    if (special && special !== 'no-come-up') return special
    this.rotations.push(`${i.agentId}->${i.targetPlanId}`)
    this.order.push(`rotate:${i.agentId}`)
    if (i.agentId !== MAIN) this.fields[i.agentId] = i.targetPlanId
    this.state = { ...this.state, activePlanByAgent: { ...this.state.activePlanByAgent, [i.agentId]: i.targetPlanId } }
    this.clock += 20_000
    this.afterRotate(i)
    if (special === 'no-come-up') return { status: 502, payload: { error: 'restarted, but not on the plan token (failed)' } }
    if (i.agentId === MAIN) this.state = { ...this.state, backend: { ...this.state.backend, lastRotationAt: this.clock } }
    return { status: 200, payload: { ok: true } }
  }

  async tick(lang: 'en' | 'hu' = 'en') {
    const at = this.clock
    const s = await runRotationTick({
      check: async () => {
        const mainPlan = this.state.activePlanByAgent[MAIN] ?? null
        const r = await runSubAgentRotation({
          plans: this.plans, state: this.state, mainAgentId: MAIN, mainPlanId: mainPlan, nowMs: this.clock,
          deps: {
            listAgents: () => Object.keys(this.fields), planOf: this.planOf, configUnreadable: (n) => this.unreadable.has(n), isRemote: () => false,
            isRunning: (n) => !this.stopped.has(n), takesPlanToken: (n) => !this.ownKey.has(n), readToken: (x) => x, probe: async (t) => this.answers[t.slice(2)] ?? week(0),
            paneIdleSamples: async (n) => [!this.busy.has(n)], warn: () => {},
          },
        })
        this.state = r.state
        return r.lines.map(rotationActionFromLine)
      },
      rotate: this.rotate,
      notify: async (t) => { this.signals.push(t); this.order.push('signal'); return true },
      readState: () => this.state,
      writeState: (x) => { this.state = JSON.parse(JSON.stringify(x)) as ClaudePlansState },
      planLabel: (id) => plan(id).label,
      rotationOn: () => true, now: () => this.clock, lang: () => lang,
      agents: {
        listAgents: () => Object.keys(this.fields), planOf: this.planOf, configUnreadable: (n) => this.unreadable.has(n),
        isRunning: (n) => !this.stopped.has(n), paneIdle: async (n) => !this.busy.has(n), sleep: async (ms) => { this.sleeps.push(ms) },
      },
    })
    this.clock = at + TICK
    return s
  }
  get move() { return this.state.groups?.moves?.[0] }
  on(planId: string): string[] { return Object.keys(this.fields).filter((n) => this.fields[n] === planId) }
}
const names = (n: number) => Array.from({ length: n }, (_, i) => `s${String(i + 1).padStart(2, '0')}`)
const shared = (n: number) => Object.fromEntries(names(n).map((x) => [x, 'a']))

describe('the whole group goes (QUOTAROTGROUP1223)', () => {
  it.each([['weekly window only', week(95)], ['5h window', five(95)]])('main agent and 14 sub-agents: all fifteen in one tick, main last, one signal, %s', async (_l, pressed) => {
    const w = new World({ ...shared(14), solo: 'c' })
    w.answers.a = pressed
    const s = await w.tick()
    expect(w.on('b')).toEqual(names(14))
    expect(w.state.activePlanByAgent[MAIN]).toBe('b')
    expect(w.fields.solo).toBe('c')
    expect(w.rotations).toEqual([...names(14), MAIN].map((n) => `${n}->b`))
    expect(w.order.slice(-2)).toEqual(['signal', `rotate:${MAIN}`])
    expect(w.signals).toEqual(['Shared Claude plan switch: Plan A -> Plan B. Agents switched: 15. The main session restarts now.'])
    expect(s.rotated).toHaveLength(15)
    expect(w.state.groups).toEqual({ movedAt: expect.objectContaining({ s01: expect.any(Number), [MAIN]: expect.any(Number) }) })
    expect(w.state.backend?.lastCheckAt).toBeDefined()
  })
  it('one restart at a time, five seconds between two', async () => {
    const w = new World(shared(4))
    await w.tick()
    expect(w.rotations).toHaveLength(5)
    expect(w.sleeps).toEqual([5_000, 5_000, 5_000, 5_000])
  })
  it('an agent on its own API key: the group goes without it, and it never causes a message', async () => {
    const w = new World(shared(4))
    w.ownKey.add('s02')
    await w.tick()
    expect(w.fields).toEqual({ s01: 'b', s02: 'a', s03: 'b', s04: 'b' })
    expect(w.signals).toEqual(['Shared Claude plan switch: Plan A -> Plan B. Agents switched: 4. The main session restarts now.'])
    w.answers.a = week(100)
    for (let i = 0; i < 3; i++) await w.tick()
    expect([w.signals.length, w.rotations.length]).toEqual([1, 4])
  })
  it('two groups in one tick: both go, and one record does not wipe the other', async () => {
    const w = new World({ s1: 'a', s2: 'a', t1: 'd', t2: 'd' }, ['a', 'b', 'c', 'd'].map(plan))
    w.answers.d = week(95)
    w.busy = new Set(['s2', 't2'])
    await w.tick()
    expect(w.state.groups?.moves?.map((m) => [m.from, m.target])).toEqual([['a', 'b'], ['d', 'c']])
    w.busy.clear()
    await w.tick()
    expect([w.on('b'), w.on('c')]).toEqual([['s1', 's2'], ['t1', 't2']])
  })
  it('a group without the main agent: the signal comes at the end', async () => {
    const w = new World(shared(3))
    w.state = { activePlanByAgent: { [MAIN]: 'c' }, plans: {} }
    await w.tick()
    expect(w.on('b')).toHaveLength(3)
    expect(w.order).toEqual(['rotate:s01', 'rotate:s02', 'rotate:s03', 'signal'])
    expect(w.signals[0]).toBe('Shared Claude plan switch: Plan A -> Plan B. Agents switched: 3.')
  })
  it('the next tick is quiet, and a new switch waits half an hour from the last one', async () => {
    const w = new World(shared(3))
    await w.tick()
    w.answers.b = week(97)
    for (let i = 0; i < 3; i++) await w.tick() // 10, 20 and 30 minutes on; the last member went a minute after the start
    expect(w.rotations).toHaveLength(4)
    await w.tick()
    expect(w.on('c')).toHaveLength(3)
  })
  it('nowhere to go: nobody moves, one signal, none in the next ticks', async () => {
    const w = new World(shared(14), ['a', 'b'].map(plan))
    w.answers.b = week(95)
    for (let i = 0; i < 4; i++) await w.tick()
    expect(w.rotations).toEqual([])
    expect(w.signals).toHaveLength(1)
    expect(w.signals[0]).toMatch(/^15 agents share the Claude plan Plan A, which is at 95% \(7d, .*no plan can take the whole group now\. The agents can still be switched by hand\.$/)
  })
  it('the plan runs out meanwhile: that is a new reason, told at once and once', async () => {
    const w = new World(shared(2), ['a', 'b'].map(plan))
    w.answers.b = week(95)
    await w.tick()
    w.answers.a = week(100)
    await w.tick()
    await w.tick()
    expect(w.signals).toHaveLength(2)
    expect(w.signals[1]).toContain('The plan is used up, so these agents cannot work now.')
    w.answers.a = week(95)
    await w.tick()
    w.answers.a = week(100)
    await w.tick()
    expect(w.signals).toHaveLength(2)
  })
  it('a wave in which every plan answers a short 429: the group restarts at most once', async () => {
    const w = new World(shared(14), ['a', 'b', 'c', 'd'].map(plan))
    w.answers = { a: SHORT_429, b: SHORT_429, c: SHORT_429, d: SHORT_429 }
    for (let i = 0; i < 12; i++) await w.tick()
    expect(w.rotations).toEqual([])
  })
})

describe('the first member is a probe', () => {
  it('two of them do not come up: both go back, the others never move, the signal says all of it', async () => {
    const w = new World(shared(14))
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    const failedAt = w.clock
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', 's02->b', 's02->a'])
    expect(w.sleeps).toEqual([5_000])
    expect(w.on('a')).toHaveLength(14)
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    expect(w.move).toBeUndefined()
    const until = w.state.groups!.failedTargets!.b
    expect(until).toBeGreaterThanOrEqual(failedAt + FAILED_TARGET_MS)
    expect(w.signals).toEqual([
      `The shared Claude plan switch stopped, did not come up on Plan B: s01 (restarted, but not on the plan token (failed)), s02 (restarted, but not on the plan token (failed)). The group stays on Plan A, and Plan B is left out until ${clockHHMM(until)}. s01 is back on its old plan. s02 is back on its old plan.`,
    ])
  })
  it.each([95, 100])('one agent that comes up nowhere does not hold the other fourteen, plan at %i%%', async (pct) => {
    const w = new World(shared(14))
    w.answers.a = week(pct)
    w.onRotate = (i) => (i.agentId === 's01' && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', ...names(14).slice(1).map((n) => `${n}->b`), `${MAIN}->b`])
    expect(w.state.groups?.failedTargets).toBeUndefined()
    expect(w.signals).toEqual(['Shared Claude plan switch: Plan A -> Plan B. Agents switched: 14. Left out: s01 (did not come up on it, back on its old plan). The main session restarts now.'])
  })
  it('the failed one could not be put back either: named, and the others go', async () => {
    const w = new World(shared(3))
    w.onRotate = (i) => (i.agentId !== 's01' ? undefined : i.restore ? { status: 500, payload: { error: 'x' } } : 'no-come-up')
    await w.tick()
    expect(w.signals[0]).toContain('Agents switched: 3. Did not come up on the new plan, needs a look: s01. The main')
  })
  it('two agents that come up nowhere hold the group once: next time they go last, and the others are over', async () => {
    const w = new World(shared(5), ['a', 'b'].map(plan))
    w.onRotate = (i) => (['s01', 's02'].includes(i.agentId) && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    for (let i = 0; i < 6; i++) await w.tick()
    expect(w.rotations).toHaveLength(4)
    expect(w.state.groups?.failedMembers).toEqual({ s01: expect.any(Number), s02: expect.any(Number) })
    for (let i = 0; i < 2; i++) await w.tick()
    expect(w.rotations.slice(4)).toEqual(['s03->b', 's04->b', 's05->b', 's01->b', 's02->b'])
    expect(w.signals.at(-1)).toContain(`Stayed: ${MAIN}. Did not come up on the new plan, needs a look: s01, s02.`)
  })
  it('a member is known to fail for a day, longer than a target is left out', async () => {
    expect(FAILED_MEMBER_MS).toBe(24 * 3_600_000)
    const w = new World(shared(3))
    w.state = { ...w.state, groups: { failedMembers: { s01: T0, s02: T0 + TICK } } }
    await w.tick()
    expect(w.rotations.map((r) => r.split('->')[0])).toEqual(['s01', 's03', 's02', MAIN])
    expect(w.state.groups?.failedMembers).toBeUndefined()
  })
  it('the second probe is busy: it is not cut off, the target is kept, and the failure still counts later', async () => {
    const w = new World(shared(3))
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    w.afterRotate = (i) => { if (i.agentId === 's01') w.busy = new Set(['s02', 's03']) }
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a'])
    expect(w.move).toMatchObject({ phase: 'probe', deferrals: 1, fails: 1 })
    w.busy.clear()
    await w.tick()
    expect(w.rotations.slice(2)).toEqual(['s02->b', 's02->a'])
    expect([w.move, w.state.activePlanByAgent[MAIN]]).toEqual([undefined, 'a'])
    expect(w.state.groups?.failedTargets?.b).toBeDefined()
  })
  it('the next tick takes the next target, the way back does not count as a switch', async () => {
    const w = new World(shared(3))
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    await w.tick()
    expect(w.on('c')).toHaveLength(3)
    expect(w.state.activePlanByAgent[MAIN]).toBe('c')
  })
  it('with no other target the failed one is tried again only after an hour', async () => {
    const w = new World(shared(3), ['a', 'b'].map(plan))
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    for (let i = 0; i < 6; i++) await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', 's02->b', 's02->a'])
    expect(w.signals).toHaveLength(2)
    expect(w.signals[1]).toContain('Plan B is left out until ')
    for (let i = 0; i < 2; i++) await w.tick()
    expect(w.rotations.slice(4, 6)).toEqual(['s03->b', 's03->a'])
  })
  it('the way back is open even when the old plan is no rotation target', async () => {
    const w = new World(shared(2), [{ ...plan('a'), channelsAllowed: false }, plan('b')])
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.fields.s01).toBe('a')
    expect(w.signals[0]).toContain('s01 is back on its old plan.')
  })
  it('somebody sets the failed probe by hand just before it is put back: left alone, and said', async () => {
    const w = new World(shared(2))
    w.onRotate = () => 'no-come-up'
    w.beforeRotate = (i) => { if (i.restore) w.fields.s01 = 'c' }
    await w.tick()
    expect(w.fields.s01).toBe('c')
    expect(w.signals[0]).toContain('The plan of s01 was set by hand meanwhile and was left alone.')
  })
  it('the way back fails: said apart', async () => {
    const w = new World(shared(2))
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : { status: 500, payload: { error: 'x' } })
    await w.tick()
    expect(w.signals[0]).toContain('Putting s01 back FAILED, it needs a look.')
    expect(w.signals[0]).not.toContain('Did not come up on the new plan')
  })
  it('the way back fails and the second one is busy: the first is not put back again in the next tick', async () => {
    const w = new World(shared(2))
    const restores: string[] = []
    w.onRotate = (i) => {
      if (i.restore) { restores.push(i.agentId); return { status: 500, payload: { error: 'x' } } }
      return i.agentId === 's01' ? 'no-come-up' : undefined
    }
    w.afterRotate = (i) => { if (i.agentId === 's01') w.busy.add('s02') }
    await w.tick()
    w.busy.clear()
    await w.tick()
    expect(restores).toEqual(['s01'])
    expect(w.rotations).toEqual(['s01->b', 's02->b', `${MAIN}->b`])
  })
  it('both failed probes are set by hand before they are put back: the target is left out all the same', async () => {
    const w = new World(shared(3))
    w.onRotate = () => 'no-come-up'
    w.beforeRotate = (i) => { if (i.restore) w.fields[i.agentId] = null }
    await w.tick()
    expect(w.state.groups?.failedTargets?.b).toBeGreaterThan(w.clock)
  })
  it('everybody was set by hand while the probe waited: that is not the target\'s fault', async () => {
    const w = new World(shared(2))
    w.state = { activePlanByAgent: {}, plans: {} }
    w.busy = new Set(names(2))
    await w.tick()
    w.busy.clear()
    w.fields = { s01: 'c', s02: null }
    await w.tick()
    expect([w.move, w.rotations, w.state.groups?.failedTargets]).toEqual([undefined, [], undefined])
  })
  it('an outsider gets onto the target while the first probe fails: the second one is not sent', async () => {
    const w = new World({ ...shared(3), solo: null })
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    w.afterRotate = (i) => { if (i.agentId === 's01') w.fields.solo = 'b' }
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a'])
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
  })
  it('two new failures: the main agent stays from a spent plan too', async () => {
    const w = new World(shared(2))
    w.answers.a = week(100)
    w.onRotate = (i) => (i.agentId !== MAIN && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', 's02->b', 's02->a'])
  })
  it('a new failure in one tick and a known one in the next: the main agent stays from a spent plan', async () => {
    const w = new World(shared(2))
    w.state = { ...w.state, groups: { failedMembers: { s02: T0 + 1e9 } } }
    w.onRotate = (i) => (i.agentId !== MAIN && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    w.afterRotate = (i) => { if (i.agentId === 's01') w.busy.add('s02') }
    await w.tick()
    w.answers.a = week(100)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', 's02->b', 's02->a'])
  })
  it('somebody set the probe by hand during its restart: its plan is not written back', async () => {
    const w = new World(shared(2))
    w.onRotate = () => 'no-come-up'
    w.afterRotate = (i) => { if (i.agentId === 's01') w.fields.s01 = 'c' }
    await w.tick()
    expect(w.fields.s01).toBe('c')
    expect(w.rotations.filter((r) => r.startsWith('s01'))).toEqual(['s01->b'])
  })
  it.each([
    ['refused before the write', { status: 409, payload: { error: 'own API key' } } as const, 'own API key'],
    ['a throwing rotation', 'throw' as const, 'Error'],
  ])('a member\'s own trouble is not the target\'s: %s, the next one is the probe', async (_l, answer, text) => {
    const w = new World(shared(3))
    w.onRotate = (i) => (i.agentId === 's01' ? answer : undefined)
    await w.tick()
    expect(w.fields).toEqual({ s01: 'a', s02: 'b', s03: 'b' })
    expect(w.state.groups?.failedTargets).toBeUndefined()
    expect(w.signals[0]).toContain(`Left out: s01 (${text}).`)
  })
  it.each([95, 100])('the sub-agents are refused before the write: the main agent goes alone, plan at %i%%', async (pct) => {
    const w = new World(shared(2))
    w.answers.a = week(pct)
    w.onRotate = (i) => (i.agentId === MAIN ? undefined : { status: 409, payload: { error: 'own API key' } })
    await w.tick()
    expect(w.rotations).toEqual([`${MAIN}->b`])
    expect(w.signals).toEqual(['Shared Claude plan switch: Plan A -> Plan B. Agents switched: 1. Left out: s01 (own API key), s02 (own API key). The main session restarts now.'])
    expect(w.state.groups?.failedTargets).toBeUndefined()
  })
  it('the main agent alone still keeps its half-hour limit, and goes when it is over', async () => {
    const w = new World(shared(1))
    w.onRotate = (i) => { if (i.agentId !== MAIN) { w.state = { ...w.state, backend: { lastRotationAt: T0 } }; return { status: 409, payload: { error: 'no' } } } }
    for (let i = 0; i < 3; i++) await w.tick()
    expect(w.rotations).toEqual([])
    await w.tick()
    expect(w.rotations).toEqual([`${MAIN}->b`])
  })
  it('the only sub-agent does not come up: the main agent goes, one failure does not decide', async () => {
    const w = new World(shared(1))
    w.onRotate = (i) => (i.agentId === 's01' && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', `${MAIN}->b`])
    expect(w.sleeps).toEqual([5_000])
  })
  it('both sub-agents fail on every target: the main agent stays while the plan lasts, and goes alone once it is spent', async () => {
    const w = new World(shared(2))
    w.onRotate = (i) => (i.agentId !== MAIN && i.targetPlanId !== 'a' ? 'no-come-up' : undefined)
    await w.tick()
    await w.tick()
    expect(w.rotations.filter((r) => r.endsWith('->a'))).toHaveLength(4)
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    w.answers.a = week(100)
    for (let i = 0; i < 6 && w.state.activePlanByAgent[MAIN] === 'a'; i++) await w.tick()
    expect(w.state.activePlanByAgent[MAIN]).toBe('b')
  })
  it('members known to fail do not come before the healthy ones because they are idle', async () => {
    const w = new World(shared(4))
    w.state = { ...w.state, groups: { failedMembers: { s01: T0 + 1e9, s02: T0 + 1e9 } } }
    w.busy = new Set(['s03', 's04'])
    w.onRotate = (i) => (['s01', 's02'].includes(i.agentId) && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    for (let i = 0; i < 12; i++) await w.tick()
    // The two at the end fail in a row, so the main agent stays: its plan is not used up.
    expect(w.rotations).toEqual(['s03->b', 's04->b', 's01->b', 's02->b'])
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
  })
  it('known failures only: two are tried, the rest stays, and from a spent plan the main agent goes', async () => {
    const w = new World(shared(4))
    w.answers.a = week(100)
    w.state = { ...w.state, groups: { failedMembers: Object.fromEntries(names(4).map((n) => [n, T0 + 1e9])) } }
    w.onRotate = (i) => (i.agentId !== MAIN && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's01->a', 's02->b', 's02->a', `${MAIN}->b`])
    expect(w.signals[0]).toContain('Agents switched: 1. Stayed: s03, s04. Left out: s01 ')
  })
  it('everybody is refused: nobody moves, and the target is not tried again in every tick', async () => {
    const w = new World(shared(3), ['a', 'b'].map(plan))
    w.state = { activePlanByAgent: {}, plans: {} }
    w.onRotate = () => ({ status: 409, payload: { error: 'no' } })
    await w.tick()
    await w.tick()
    expect(w.rotations).toEqual([])
    expect(w.state.groups?.failedTargets?.b).toBeDefined()
    expect(w.signals).toHaveLength(2)
    expect(w.signals[0]).toContain('none of the agents could switch')
  })
  it('an idle member goes first; when all are busy the probe waits, at most three ticks', async () => {
    const w = new World(shared(3))
    w.busy = new Set(['s01', 's02'])
    await w.tick()
    expect(w.rotations).toEqual(['s03->b'])
    const all = new World(shared(3))
    all.busy = new Set(names(3))
    for (let i = 0; i < SUBAGENT_MAX_DEFERRALS; i++) await all.tick()
    expect(all.rotations).toEqual([])
    all.stopped.add('s02')
    await all.tick()
    expect(all.rotations).toEqual(['s01->b', 's03->b', `${MAIN}->b`])
  })
  it('an agent stopped while the probe waited is not started as the probe', async () => {
    const w = new World(shared(3))
    w.busy = new Set(names(3))
    await w.tick()
    w.busy.clear()
    w.stopped.add('s01')
    await w.tick()
    expect(w.rotations).toEqual(['s02->b', 's03->b', `${MAIN}->b`])
  })
  it('the target fills up while the probe still waits: nobody went, so nothing is said, and the group decides again', async () => {
    const w = new World(shared(3))
    w.busy = new Set(names(3))
    await w.tick()
    w.answers.b = week(93)
    await w.tick()
    expect([w.move, w.signals, w.rotations]).toEqual([undefined, [], []])
    w.busy.clear()
    await w.tick()
    expect(w.on('c')).toHaveLength(3)
  })
})

describe('over several ticks', () => {
  it('a busy member follows later to the same target, the main agent waits for it', async () => {
    const w = new World(shared(4))
    w.busy = new Set(['s02'])
    await w.tick()
    expect(w.on('b')).toEqual(['s01', 's03', 's04'])
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    expect(w.signals).toEqual([])
    expect(w.move).toMatchObject({ phase: 'bulk', deferrals: 1, members: { s02: 'waiting', [MAIN]: 'waiting' } })
    expect(w.move!.moving).toBeUndefined()
    w.busy.clear()
    w.sleeps = []
    await w.tick()
    expect(w.on('b')).toHaveLength(4)
    expect(w.sleeps).toEqual([5_000]) // s02, then the main agent
    expect(w.state.activePlanByAgent[MAIN]).toBe('b')
    expect(w.signals).toEqual(['Shared Claude plan switch: Plan A -> Plan B. Agents switched: 5. The main session restarts now.'])
  })
  it('a spent plan waits for nobody', async () => {
    const w = new World(shared(4))
    w.answers.a = week(100)
    w.busy = new Set(names(4))
    await w.tick()
    expect(w.on('b')).toHaveLength(4)
  })
  it('a member that got busy during the earlier restarts is not cut off', async () => {
    const w = new World(shared(3))
    w.afterRotate = (i) => { if (i.agentId === 's01') w.busy.add('s03') }
    await w.tick()
    expect(w.on('b')).toEqual(['s01', 's02'])
  })
  it('a later member fails: the others go on, and it is named', async () => {
    const w = new World(shared(4))
    w.onRotate = (i) => (i.agentId === 's02' ? 'no-come-up' : i.agentId === 's03' ? 'throw' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's02->b', 's04->b', `${MAIN}->b`])
    expect(w.signals[0]).toBe('Shared Claude plan switch: Plan A -> Plan B. Agents switched: 3. Did not come up on the new plan, needs a look: s02. Left out: s03 (Error). The main session restarts now.')
  })
  it('after the first one came up nobody does: two failures in a row stop it, the rest and the main agent stay', async () => {
    const w = new World(shared(14))
    w.onRotate = (i) => (i.targetPlanId === 'b' && i.agentId !== 's01' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->b', 's02->b', 's03->b'])
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    expect(w.move).toBeUndefined()
    expect(w.signals).toEqual([`The shared Claude plan switch was cut short (two agents in a row did not come up on it): Plan A -> Plan B. Switched: s01. Stayed: ${[...names(14).slice(3), MAIN].join(', ')}. Did not come up on the new plan, needs a look: s02, s03.`])
  })
  it('the last two fail: the main agent does not follow; with one good between them it does', async () => {
    for (const [bad, main] of [[['s03', 's04'], 'a'], [['s02', 's04'], 'b']] as Array<[string[], string]>) {
      const w = new World(shared(4))
      w.onRotate = (i) => (bad.includes(i.agentId) ? 'no-come-up' : undefined)
      await w.tick()
      expect(w.state.activePlanByAgent[MAIN]).toBe(main)
    }
  })
  it('the two failures may fall into two ticks', async () => {
    const w = new World(shared(3))
    w.busy = new Set(['s03'])
    w.onRotate = (i) => (i.agentId === 's01' ? undefined : 'no-come-up')
    await w.tick()
    expect(w.move).toMatchObject({ phase: 'bulk', fails: 1 })
    expect(w.move!.moving).toBeUndefined()
    w.busy.clear()
    await w.tick()
    expect([w.move, w.state.activePlanByAgent[MAIN]]).toEqual([undefined, 'a'])
  })
  it('the main agent does not come up: the first signal said it was going, a second one says it failed', async () => {
    const w = new World(shared(2))
    w.onRotate = (i) => (i.agentId === MAIN ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.signals).toHaveLength(2)
    expect(w.signals[1]).toContain('(the main agent\'s switch failed: restarted, but not on the plan token (failed))')
    expect(w.signals[1]).toContain(`needs a look: ${MAIN}.`)
    expect(w.state.groups?.failedMembers).toBeUndefined()
    expect(w.move).toBeUndefined()
  })
  it('the main agent\'s own half-hour limit holds only the main agent back', async () => {
    const w = new World(shared(2))
    w.afterRotate = (i) => { if (i.agentId === 's01') w.state = { ...w.state, backend: { lastRotationAt: w.clock } } }
    await w.tick()
    expect(w.on('b')).toHaveLength(2)
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    await w.tick()
    await w.tick()
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    await w.tick()
    await w.tick()
    expect(w.state.activePlanByAgent[MAIN]).toBe('b')
    expect(w.signals).toHaveLength(1)
  })
  it('the target fills up meanwhile: the move ends, the signal says who went and who stayed', async () => {
    const w = new World(shared(3))
    w.busy = new Set(['s03'])
    await w.tick()
    w.answers.b = week(93)
    await w.tick()
    expect(w.move).toBeUndefined()
    expect(w.signals[0]).toBe(`The shared Claude plan switch was cut short (the target itself filled up meanwhile): Plan A -> Plan B. Switched: s01, s02. Stayed: s03, ${MAIN}.`)
    w.busy.clear()
    await w.tick()
    expect([w.fields.s03, w.state.activePlanByAgent[MAIN]]).toEqual(['c', 'c'])
  })
  it('the target cannot be measured: everybody holds still, and the move ends when its time is over', async () => {
    const w = new World(shared(3))
    w.busy = new Set(['s03'])
    await w.tick()
    w.busy.clear()
    w.answers.b = { ok: false, error: 'network', message: 'x' } as ProbeResult
    const ticks = Math.ceil(moveLifetimeMs(rotationCheckEveryMs()) / TICK)
    for (let i = 0; i < ticks; i++) await w.tick()
    expect(w.rotations).toHaveLength(2)
    expect(w.move).toBeDefined()
    await w.tick()
    expect(w.move).toBeUndefined()
    expect(w.signals).toEqual([`The shared Claude plan switch was cut short (it ran out of time): Plan A -> Plan B. Switched: s01, s02. Stayed: s03, ${MAIN}.`])
  })
  it('its lifetime covers the waiting ticks, the half-hour limit and two ticks more, whatever the tick length is', () => {
    expect(moveLifetimeMs(TICK)).toBe((SUBAGENT_MAX_DEFERRALS + 2) * TICK + MAIN_ROTATION_MIN_GAP_MS)
    expect(moveLifetimeMs(1440 * 60_000)).toBeGreaterThan(SUBAGENT_MAX_DEFERRALS * 1440 * 60_000)
  })
})

describe('a person is stronger than the move', () => {
  it.each([['another plan', 'c'], ['no plan of its own', null], ['the target itself', 'b']])('a waiting member set by hand to %s stays there, not restarted', async (_l, value) => {
    const w = new World(shared(4))
    w.afterRotate = (i) => { if (i.agentId === 's01') w.fields.s03 = value }
    await w.tick()
    expect(w.fields).toEqual({ s01: 'b', s02: 'b', s03: value, s04: 'b' })
    expect(w.rotations.some((r) => r.startsWith('s03'))).toBe(false)
    expect(w.signals[0]).toContain('Left out: s03 (set by hand meanwhile).')
  })
  it('set by hand between the executor\'s last look and the write: still not overwritten', async () => {
    const w = new World(shared(3))
    w.beforeRotate = (i) => { if (i.agentId === 's02') w.fields.s02 = 'c' }
    await w.tick()
    expect(w.fields).toEqual({ s01: 'b', s02: 'c', s03: 'b' })
    expect(w.signals[0]).toContain('Left out: s02 (set by hand meanwhile).')
  })
  it('a member that already went and was put back on the old plan is not taken again by this move', async () => {
    const w = new World(shared(4))
    w.busy = new Set(['s04'])
    await w.tick()
    w.fields.s01 = 'a'
    w.busy.clear()
    await w.tick()
    expect(w.rotations.filter((r) => r.startsWith('s01'))).toHaveLength(1)
    expect(w.fields.s01).toBe('a')
    expect(w.fields.s04).toBe('b')
  })
  it('the main agent switched by hand meanwhile is left alone', async () => {
    const w = new World(shared(2))
    w.afterRotate = (i) => { if (i.agentId === 's02') w.state = { ...w.state, activePlanByAgent: { ...w.state.activePlanByAgent, [MAIN]: 'c' } } }
    await w.tick()
    expect(w.rotations.some((r) => r.startsWith(MAIN))).toBe(false)
    expect(w.signals[0]).toContain(`Left out: ${MAIN} (set by hand meanwhile).`)
  })
  it('an agent stopped meanwhile is not started by the move', async () => {
    const w = new World(shared(4))
    w.afterRotate = (i) => { if (i.agentId === 's01') w.stopped.add('s03') }
    await w.tick()
    expect(w.fields.s03).toBe('a')
    expect(w.signals[0]).toContain('Left out: s03 (not running).')
  })
  it('an outsider gets onto the target meanwhile: nobody follows, its quota is not shared with the rest', async () => {
    const w = new World({ ...shared(4), solo: null })
    w.afterRotate = (i) => { if (i.agentId === 's02') w.fields.solo = 'b' }
    await w.tick()
    expect(w.on('b')).toEqual(['s01', 's02', 'solo'])
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    expect(w.signals[0]).toContain('(somebody else got onto the target meanwhile: solo)')
    expect(w.signals[0]).toContain(`Stayed: s03, s04, ${MAIN}.`)
  })
  it('an outsider gets onto the target after the last sub-agent went: the main agent stays', async () => {
    const w = new World({ ...shared(2), solo: null })
    w.afterRotate = (i) => { if (i.agentId === 's02') w.fields.solo = 'b' }
    await w.tick()
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
    expect(w.signals).toEqual([expect.stringContaining(`Stayed: ${MAIN}.`)])
  })
  it('an agent config becomes unreadable meanwhile: the move holds, and goes on once it is readable', async () => {
    const w = new World({ ...shared(3), solo: 'c' })
    w.afterRotate = (i) => { if (i.agentId === 's01') w.unreadable.add('solo') }
    await w.tick()
    expect(w.on('b')).toEqual(['s01'])
    w.afterRotate = () => undefined
    w.unreadable.clear()
    await w.tick()
    expect(w.on('b')).toHaveLength(3)
  })
})

describe('the dashboard stops in the middle and starts again', () => {
  /** Runs the first tick, and returns a fresh world as the disk was at the moment `when` was true. */
  async function cutAt(when: (i: RotateInput) => boolean, phase: 'before the write' | 'after the write', setup: (w: World) => void = () => undefined): Promise<World> {
    const w = new World(shared(4))
    setup(w)
    let cut: World | null = null
    const take = (i: RotateInput): void => {
      if (cut || !when(i)) return
      cut = new World({ ...w.fields })
      cut.state = JSON.parse(JSON.stringify(w.state)) as ClaudePlansState
      cut.clock = w.clock + TICK
    }
    const own = w.onRotate
    w.onRotate = (i) => { if (phase === 'before the write') take(i); return own(i) }
    w.afterRotate = (i) => { if (phase === 'after the write') take(i) }
    await w.tick()
    expect(cut).not.toBeNull()
    return cut!
  }
  it.each([
    ['before the probe\'s field is written', 's01', 'before the write', ['s01', 's02', 's03', 's04']],
    ['while the probe restarts: its outcome is decided first', 's01', 'after the write', ['s01', 's02', 's03', 's04']],
    ['before a later member is written', 's03', 'before the write', ['s03', 's04']],
    ['while a later member restarts', 's03', 'after the write', ['s03', 's04']],
  ] as Array<[string, string, 'before the write' | 'after the write', string[]]>)('%s', async (_l, name, phase, rest) => {
    const w = await cutAt((i) => i.agentId === name, phase)
    await w.tick()
    expect(w.rotations).toEqual([...rest, MAIN].map((n) => `${n}->b`))
    expect(w.on('b')).toHaveLength(4)
    expect(w.signals).toHaveLength(1)
    expect(w.signals[0]).toContain('Agents switched: 5.')
  })
  it('the cut off probe is looked at again before anybody else is sent, whatever its place in the order is', async () => {
    const w = await cutAt((i) => i.agentId === 's02', 'after the write', (x) => { x.busy.add('s01') })
    await w.tick()
    expect(w.rotations[0]).toBe('s02->b')
    expect(w.on('b')).toHaveLength(4)
  })
  it('the probe, looked at again after the restart, fails: it goes back and the others stay', async () => {
    const w = await cutAt((i) => i.agentId === 's01', 'after the write')
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.on('a')).toHaveLength(4)
    expect(w.signals[0]).toContain('s01 is back on its old plan.')
  })
  it('the probe had failed and was not put back yet: that is finished first, then the second one tries', async () => {
    const w = await cutAt((i) => i.targetPlanId === 'a', 'before the write', (x) => { x.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined) })
    expect(w.fields.s01).toBe('b')
    w.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->a', 's02->b', 's02->a'])
    expect(w.on('a')).toHaveLength(4)
    expect(w.signals[0]).toContain('s01 (interrupted), s02 (')
  })
  it('a failure that was cut off is a new one: after a known one too, the main agent does not go alone from a spent plan', async () => {
    const w = await cutAt((i) => i.targetPlanId === 'a', 'before the write', (x) => { x.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined) })
    w.answers.a = week(100)
    w.state = { ...w.state, groups: { ...w.state.groups, failedMembers: { ...w.state.groups?.failedMembers, s02: w.clock + TICK, s03: w.clock + TICK, s04: w.clock + TICK } } }
    w.onRotate = (i) => (i.agentId !== MAIN && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await w.tick()
    expect(w.rotations).toEqual(['s01->a', 's02->b', 's02->a'])
    expect(w.state.activePlanByAgent[MAIN]).toBe('a')
  })
  it('the probe cut off in the middle decides first, also when it is known to fail', async () => {
    const w = await cutAt((i) => i.agentId === 's01', 'after the write')
    w.state = { ...w.state, groups: { ...w.state.groups, failedMembers: { s01: w.clock + 1e9 } } }
    await w.tick()
    expect(w.rotations[0]).toBe('s01->b')
  })
  it('after the main agent came up: it is not restarted a second time', async () => {
    const w = await cutAt((i) => i.agentId === MAIN, 'after the write')
    w.state = { ...w.state, backend: { lastRotationAt: w.clock - TICK } }
    await w.tick()
    expect(w.rotations).toEqual([])
    expect(w.move).toBeUndefined()
  })
  it('an agent that is down because its restart was cut off is started by the move', async () => {
    const w = await cutAt((i) => i.agentId === 's03', 'after the write')
    w.stopped.add('s03')
    w.onRotate = (i) => { w.stopped.delete(i.agentId) }
    await w.tick()
    expect(w.rotations[0]).toBe('s03->b')
  })
})

describe('the owner\'s text', () => {
  it('what makes a reason new: the plan runs out, another target fails, another config is unreadable; not the clock or the figures', () => {
    const reason = (over: Record<string, string>): string => {
      const f: Record<string, string> = { members: 's01,s02', main: 'no', spent: 'no', failed: '-', unreadable: '-', currentPct: '95', ...over }
      return groupNoAlternativeText('', 'en', { planLabel: (id) => id, clock: String, field: (_l, k) => f[k] ?? '' }).reason
    }
    const cases: Array<Record<string, string>> = [{}, { spent: 'yes' }, { failed: 'b:1' }, { failed: 'c:1' }, { failed: 'b:1,c:1' }, { unreadable: 'solo' }, { unreadable: 'other' }]
    const all = cases.map(reason)
    expect(new Set(all).size).toBe(all.length)
    expect(reason({ failed: 'c:9,b:8', currentPct: '97' })).toBe(reason({ failed: 'b:1,c:1' }))
  })
  it('Hungarian: the finished switch, the failed probe, the unreadable config', async () => {
    const done = new World(shared(2))
    await done.tick('hu')
    expect(done.signals).toEqual(['Közös Claude-plan váltás: Plan A -> Plan B. Átállt: 3 ügynök. A fő munkamenet most újraindul.'])
    const failed = new World(shared(2))
    failed.onRotate = (i) => (i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await failed.tick('hu')
    expect(failed.signals[0]).toMatch(/^A közös Claude-plan váltás megállt, nem indult el a\(z\) Plan B csomagon: s01 \(.*\), s02 \(.*\)\. A csoport a\(z\) Plan A csomagon maradt, a\(z\) Plan B \d\d:\d\d-ig kimarad\. s01 visszakerült a régi csomagjára\. s02 visszakerült a régi csomagjára\.$/)
    const one = new World(shared(2))
    one.onRotate = (i) => (i.agentId === 's01' && i.targetPlanId === 'b' ? 'no-come-up' : undefined)
    await one.tick('hu')
    expect(one.signals[0]).toContain('Kimaradt: s01 (nem indult el rajta, visszakerült a régi csomagjára).')
    const wave = new World(shared(4))
    wave.onRotate = (i) => (i.agentId === 's01' ? undefined : 'no-come-up')
    await wave.tick('hu')
    expect(wave.signals[0]).toContain('félbemaradt (két ügynök egymás után nem indult el rajta)')
    const blind = new World({ ...shared(2), solo: 'b' })
    blind.unreadable.add('solo')
    blind.answers.a = week(100)
    await blind.tick('hu')
    expect(blind.rotations).toEqual([])
    expect(blind.signals[0]).toContain('A csomag elfogyott, ezek az ügynökök most nem tudnak dolgozni.')
    expect(blind.signals[0]).toContain('Nem olvasható az ügynök beállítása: solo.')
  })
})
