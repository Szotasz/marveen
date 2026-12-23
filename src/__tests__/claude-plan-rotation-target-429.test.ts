// QUOTATARGET429X1223: the target choice did not look at whether the candidate's own last probe was a 429. Without a 5h
// window in the answer such a plan counted as free, so the rotation could switch onto an exhausted plan.
// Driven by rate-limit headers through the real parser; settings, plans, the vault and the state file are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ClaudePlan } from '../web/claude-plans.js'
import type { ClaudePlansState } from '../web/claude-plans-state.js'

const plan = (id: string): ClaudePlan => ({ id, label: `L-${id}`, tokenSecretId: `S-${id}`, planType: 'personal', channelsAllowed: true })
let plans: ClaudePlan[] = []
let state: ClaudePlansState = { activePlanByAgent: {}, plans: {} }
vi.mock('../config.js', async (o) => ({ ...(await o<typeof import('../config.js')>()), MAIN_AGENT_ID: 'marveen' }))
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (k: string) =>
    ({ CLAUDE_ROTATION_ENABLED: '1', MAIN_AGENT_ISOLATED_CONFIG: '1', CLAUDE_PLAN_USAGE_REFRESH: '1', MAIN_AGENT_CONFIG_DIR: '' } as Record<string, string>)[k] ?? '0',
}))
vi.mock('../web/vault.js', () => ({ getSecret: (id: string) => id }))
vi.mock('../web/agent-config.js', async (o) => ({ ...(await o<typeof import('../web/agent-config.js')>()), readAgentAuthMode: () => 'shared' }))
vi.mock('../web/claude-plans.js', async (o) => ({
  ...(await o<typeof import('../web/claude-plans.js')>()), readClaudePlans: () => plans, subAgentTokenPlanIds: () => new Set(),
}))
vi.mock('../web/claude-plans-state.js', async (o) => ({
  ...(await o<typeof import('../web/claude-plans-state.js')>()),
  readClaudePlansState: () => state, writeClaudePlansState: (n: ClaudePlansState) => { state = n },
}))

const { rotateCheckOnce } = await import('../claude-plan-rotate-check-run.js')
const { candidateFromObservation } = await import('../claude-plan-rotation.js')
const { runSubAgentRotation } = await import('../claude-plan-subagent-rotation.js')
const { probePlanUsage, observationFromProbe, CANDIDATE_429_FRESH_MS, PROBE_MIN_INTERVAL_MS } = await import('../claude-plan-usage-probe.js')
const { activeReadingFromResult } = await import('../claude-plan-rotate-heartbeat.js')

const MIN = 60_000
const H = 3600
const T0 = Date.UTC(2026, 11, 23, 5, 0, 0)
interface Win { pct: number; status?: string; inSec?: number }
interface Answer { five?: Win; seven?: Win; overall?: string; http?: number; retryAfter?: number; dead?: boolean }
/** One API answer, as its headers; `dead` is a network failure. */
function response(a: Answer): Response {
  if (a.dead) throw new Error('down')
  const now = Math.floor(Date.now() / 1000)
  const headers: Record<string, string> = {}
  const put = (key: string, w: Win | undefined, inSec: number) => {
    if (!w) return
    headers[`anthropic-ratelimit-unified-${key}-utilization`] = String(w.pct / 100)
    headers[`anthropic-ratelimit-unified-${key}-reset`] = String(now + (w.inSec ?? inSec))
    headers[`anthropic-ratelimit-unified-${key}-status`] = w.status ?? 'allowed'
  }
  put('5h', a.five, 3 * H)
  put('7d', a.seven, 72 * H)
  if (a.overall) headers['anthropic-ratelimit-unified-status'] = a.overall
  if (a.retryAfter !== undefined) headers['retry-after'] = String(a.retryAfter)
  return new Response('{}', { status: a.http ?? 200, headers })
}
const PRESSED: Answer = { seven: { pct: 97 }, overall: 'allowed' }
const CALM: Answer = { seven: { pct: 5 }, overall: 'allowed' }

/** The main agent on plan a, under pressure; the others answer as given, calm by default. The lines of one tick. */
async function mainTick(answers: Record<string, Answer>): Promise<string[]> {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const id = String((init.headers as Record<string, string>).Authorization).split('S-')[1]
    return response(id === 'a' ? PRESSED : answers[id] ?? CALM)
  })
  return (await rotateCheckOnce()).map((x) => x.line)
}

/** A sub-agent on plan a, under pressure, the main agent on m. */
async function subTick(answers: Record<string, Answer>): Promise<string[]> {
  const r = await runSubAgentRotation({
    plans: [plan('m'), ...plans], mainAgentId: 'marveen', mainPlanId: null, nowMs: Date.now(), state: { ...state, activePlanByAgent: { marveen: 'm' } },
    deps: {
      listAgents: () => ['iris'], planOf: () => 'a', configUnreadable: () => false, isRemote: () => false, isRunning: () => true, takesPlanToken: () => true, readToken: (s) => s,
      probe: (token) => {
        const id = token.replace('S-', '')
        return probePlanUsage(token, { fetchImpl: async () => response(id === 'a' ? PRESSED : answers[id] ?? CALM) })
      },
      paneIdleSamples: async () => [true], warn: () => {},
    },
  })
  state = r.state
  return r.lines
}
const paths: Array<[string, (answers: Record<string, Answer>) => Promise<string[]>]> = [['main agent', mainTick], ['sub-agent', subTick]]
const later = (min: number) => vi.setSystemTime(Date.now() + min * MIN)

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ['Date'] })
  plans = [plan('a'), plan('b')]
  state = { activePlanByAgent: { marveen: 'a' }, plans: {} }
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

const OVERALL: Answer = { seven: { pct: 50 }, overall: 'rejected', http: 429, retryAfter: 2 * H }
const LONG: Answer = { http: 429, retryAfter: 2 * H }
const SHORT: Answer = { http: 429, retryAfter: 30 }

describe.each(paths)('%s: a candidate whose own probe answered 429', (_who, tick) => {
  it.each([['rejected overall, a calm week, no 5h window', OVERALL], ['no headers, a long retry-after', LONG]] as Array<[string, Answer]>)(
    '%s: not a target, the next plan is; alone it is NO_ALTERNATIVE', async (_n, b) => {
      expect((await tick({ b }))[0]).toMatch(/NO_ALTERNATIVE agent=/)
      later(40)
      plans = [plan('a'), plan('b'), plan('c')]
      expect((await tick({ b }))[0]).toMatch(/ROTATE agent=\S+ target=c /)
    })
  it('one short 429 without headers does not exclude it', async () => {
    expect((await tick({ b: SHORT }))[0]).toMatch(/ROTATE agent=\S+ target=b /)
  })
  it.each([[31, true], [60, true], [61, false]] as Array<[number, boolean]>)('two of them %i minutes apart: excluded=%s', async (gap, excluded) => {
    await tick({ b: SHORT })
    later(gap)
    expect((await tick({ b: SHORT }))[0]).toMatch(excluded ? /NO_ALTERNATIVE agent=/ : /ROTATE agent=\S+ target=b /)
  })
  it('a 429 that is not a refusal, or one with a 5h window, is judged by its windows as before', async () => {
    expect((await tick({ b: { seven: { pct: 50 }, overall: 'allowed', http: 429 } }))[0]).toMatch(/ROTATE agent=\S+ target=b /)
    later(40)
    expect((await tick({ b: { ...OVERALL, five: { pct: 10 } } }))[0]).toMatch(/ROTATE agent=\S+ target=b /)
  })
  it('a failed probe later does not free it, a good answer does', async () => {
    await tick({ b: LONG })
    later(40)
    expect((await tick({ b: { dead: true } }))[0]).toMatch(/NO_ALTERNATIVE agent=/)
    later(40)
    expect((await tick({ b: CALM }))[0]).toMatch(/ROTATE agent=\S+ target=b /)
    expect(state.plans.b).not.toHaveProperty('exhaustedUntil')
  })
  it('a later 429 that says nothing about exhaustion does not free it either', async () => {
    await tick({ b: LONG })
    later(40)
    expect((await tick({ b: { seven: { pct: 50 }, overall: 'allowed', http: 429 } }))[0]).toMatch(/NO_ALTERNATIVE agent=/)
    expect(state.plans.b.exhaustedUntil).toBe(T0 / 1000 + 2 * H)
  })
  it('every candidate excluded: the agent stays, and says so', async () => {
    plans = [plan('a'), plan('b'), plan('c')]
    await tick({ b: SHORT, c: SHORT })
    later(40)
    const lines = await tick({ b: SHORT, c: SHORT })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/NO_ALTERNATIVE agent=\S+ .*trigger=7d/)
  })
  it('a shorter 429 later does not shorten a longer one', async () => {
    await tick({ b: { http: 429, retryAfter: 5 * H } })
    later(40)
    await tick({ b: { http: 429, retryAfter: 10 * 60 } })
    expect(state.plans.b.exhaustedUntil).toBe(T0 / 1000 + 5 * H)
  })
  it('the state gets no invented 5h window', async () => {
    await tick({ b: OVERALL })
    expect(Object.keys(state.plans.b.windows)).toEqual(['seven_day'])
    expect(state.plans.b.exhaustedUntil).toBe(T0 / 1000 + 2 * H)
  })
})

describe.each(paths)('%s: a plan with no numbers at all ranks behind every measured one', (_who, tick) => {
  const b: Answer = { dead: true }
  it.each([['40%', 40], ['88%, near its own limit', 88]] as Array<[string, number]>)('a measured plan at %s wins', async (_n, pct) => {
    plans = [plan('a'), plan('b'), plan('c')]
    expect((await tick({ b, c: { seven: { pct } } }))[0]).toMatch(/ROTATE agent=\S+ target=c /)
  })
  it('with nothing measured it is still the target, and the lower id wins as before', async () => {
    plans = [plan('a'), plan('c'), plan('b')]
    expect((await tick({ b, c: b }))[0]).toMatch(/ROTATE agent=\S+ target=b /)
  })
  it('a measured plan that is spent itself does not hold it back', async () => {
    plans = [plan('a'), plan('b'), plan('c')]
    expect((await tick({ b, c: { seven: { pct: 95 } } }))[0]).toMatch(/ROTATE agent=\S+ target=b /)
  })
  it('a plan measured earlier keeps its numbers over a failed probe, so it still counts as measured', async () => {
    plans = [plan('a'), plan('c')]
    await tick({ c: { seven: { pct: 40 } } })
    later(40)
    plans = [plan('a'), plan('b'), plan('c')]
    expect((await tick({ b, c: b }))[0]).toMatch(/ROTATE agent=\S+ target=c /)
    expect(state.plans.c.lastProbe).toMatchObject({ ok: false, error: 'network' })
  })
})

describe('either window alone is a measurement', () => {
  it.each(['five_hour', 'seven_day'])('%s', (key) => {
    const w = { usedPercent: 10, resetsAt: T0 / 1000 + 2 * H }
    expect(candidateFromObservation('b', { observedAt: T0, windows: { [key]: w } }, T0)).not.toHaveProperty('unmeasured')
    expect(candidateFromObservation('b', { observedAt: T0, windows: {} }, T0)).toHaveProperty('unmeasured', true)
  })
})

describe('the exclusion ends by itself', () => {
  it('to the second it names', () => {
    const until = T0 / 1000 + 2 * H
    const at = (nowMs: number) => candidateFromObservation('b', { observedAt: T0, windows: {}, exhaustedUntil: until }, nowMs)
    expect(at(until * 1000 - 1)).toBeNull()
    expect(at(until * 1000)).toMatchObject({ planId: 'b', freeFivePct: 100, freeSevenDayPct: 100 })
  })
})

describe('the active plan keeps its own 30 minutes', () => {
  const at = (min: number) => ({ at: T0 - min * MIN, ok: false, error: 'rate_limited', headerless: true })
  it.each([[30, true], [31, false], [60, false]] as Array<[number, boolean]>)('two header-less 429s %i minutes apart: exhausted=%s, as a candidate always', async (gap, exhausted) => {
    const result = await probePlanUsage('t', { fetchImpl: async () => response(SHORT) })
    expect(activeReadingFromResult(result, at(gap), T0) !== null).toBe(exhausted)
    const marked = observationFromProbe(result, { observedAt: 0, source: 'probe', windows: {}, lastProbe: at(gap) }, T0)
    expect(marked.exhaustedUntil).toBe(T0 / 1000 + H)
  })
  it('the candidate\'s gap follows the probe interval', () => {
    expect(CANDIDATE_429_FRESH_MS).toBe(2 * PROBE_MIN_INTERVAL_MS)
  })
})

describe('two agents on one plan', () => {
  it('one short 429 seen by both in one tick does not mark the plan', async () => {
    const r = await runSubAgentRotation({
      plans, mainAgentId: 'marveen', mainPlanId: null, nowMs: T0, state: { activePlanByAgent: { marveen: 'b' }, plans: {} },
      deps: {
        listAgents: () => ['iris', 'zara'], planOf: () => 'a', configUnreadable: () => false, isRemote: () => false, isRunning: () => true, takesPlanToken: () => true, readToken: (s) => s,
        probe: (token) => probePlanUsage(token, { fetchImpl: async () => response(SHORT) }), paneIdleSamples: async () => [true], warn: () => {},
      },
    })
    expect(r.state.plans.a.lastProbe).toMatchObject({ error: 'rate_limited', headerless: true })
    expect(r.state.plans.a).not.toHaveProperty('exhaustedUntil')
  })
  it('the main agent after a sub-agent: the same', async () => {
    const own = { at: T0, ok: false, error: 'rate_limited', httpStatus: 429, headerless: true }
    vi.doMock('../web/claude-plan-subagent-wiring.js', () => ({ runSubAgentStage: async (_p: unknown, s: ClaudePlansState) => ({
      lines: [], mainHandled: false, groupTargets: new Set(), state: { ...s, plans: { ...s.plans, a: { observedAt: 0, source: 'probe', windows: {}, lastProbe: own } } },
    }) }))
    const registry = await import('../web/claude-plans.js')
    const spy = vi.spyOn(registry, 'subAgentTokenPlanIds')
    spy.mockReturnValue(new Set(['a']))
    try {
      vi.stubGlobal('fetch', async () => response(SHORT))
      expect(await rotateCheckOnce()).toEqual([])
      expect(state.plans.a.lastProbe).toMatchObject({ headerless: true })
      expect(state.plans.a).not.toHaveProperty('exhaustedUntil')
    } finally { spy.mockRestore(); vi.doUnmock('../web/claude-plan-subagent-wiring.js') }
  })
})
