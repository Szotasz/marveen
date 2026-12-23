// QUOTAMOD5H1223: some plans' answers carry no 5h window. The rotation then used to read "no data": the main agent
// switched only on a 429, a sub-agent not even then. The weekly window now decides alone, for both.
// Driven by rate-limit headers through the real parser; settings, plans, the vault and the state file are mocked.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ClaudePlan } from '../web/claude-plans.js'
import type { ClaudePlansState } from '../web/claude-plans-state.js'

const plan = (id: string): ClaudePlan => ({ id, label: `L-${id}`, tokenSecretId: `S-${id}`, planType: 'personal', channelsAllowed: true })
let plans: ClaudePlan[] = []
let state: ClaudePlansState = { activePlanByAgent: {}, plans: {} }
let isolated = '1'
// The sub-agent stage of the main agent's tick, off unless a test sets it.
let subPlanIds = new Set<string>()
let subStage: (s: ClaudePlansState) => ClaudePlansState = (s) => s
vi.mock('../web/claude-plan-subagent-wiring.js', () => ({ runSubAgentStage: async (_p: ClaudePlan[], s: ClaudePlansState) => ({ lines: [], mainHandled: false, groupTargets: new Set(), state: subStage(s) }) }))
vi.mock('../config.js', async (o) => ({ ...(await o<typeof import('../config.js')>()), MAIN_AGENT_ID: 'marveen' }))
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (k: string) =>
    ({ CLAUDE_ROTATION_ENABLED: '1', MAIN_AGENT_ISOLATED_CONFIG: isolated, MAIN_AGENT_CONFIG_DIR: '' } as Record<string, string>)[k] ?? '0',
}))
vi.mock('../web/vault.js', () => ({ getSecret: (id: string) => id }))
vi.mock('../web/agent-config.js', async (o) => ({ ...(await o<typeof import('../web/agent-config.js')>()), readAgentAuthMode: () => 'shared' }))
vi.mock('../web/claude-plans.js', async (o) => ({
  ...(await o<typeof import('../web/claude-plans.js')>()), readClaudePlans: () => plans, subAgentTokenPlanIds: () => subPlanIds,
}))
vi.mock('../web/claude-plans-state.js', async (o) => ({
  ...(await o<typeof import('../web/claude-plans-state.js')>()),
  readClaudePlansState: () => state, writeClaudePlansState: (n: ClaudePlansState) => { state = n },
}))

const { rotateCheckOnce } = await import('../claude-plan-rotate-check-run.js')
const { decideAndRecord, activeReadingFromProbe, activeReadingFromUsageCollect, activeReadingNearLimit } = await import('../claude-plan-rotate-heartbeat.js')
const { candidateFromObservation, pickRotationTarget, decideRotationAction, IDLE_PROBE_GATE } = await import('../claude-plan-rotation.js')
const { runSubAgentRotation, reusesLastReading, windowSpent, SUBAGENT_QUIET_PROBE_MS } = await import('../claude-plan-subagent-rotation.js')
const { probePlanUsage } = await import('../claude-plan-usage-probe.js')
const { readingFromProbe } = await import('../claude-ratelimit-reading.js')

const H = 3600
interface Win { pct: number; status?: string; inSec?: number }
interface Answer { five?: Win; seven?: Win; overall?: string; http?: number; retryAfter?: number }
/** One API answer, as its headers. */
function response(a: Answer): Response {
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
const CALM: Answer = { five: { pct: 5 }, seven: { pct: 5 } }

/** The main agent on plan a, which answers `a`; b is calm. The lines of one tick. */
async function mainTick(a: Answer): Promise<string[]> {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    response(String((init.headers as Record<string, string>).Authorization).endsWith('S-a') ? a : CALM))
  return (await rotateCheckOnce()).map((x) => x.line)
}

/** Sub-agents on their plans, the main agent on m. `answers` per plan id, calm by default. */
async function subTick(opts: { answers: Record<string, Answer>; agents?: Record<string, string>; from?: ClaudePlansState; busy?: boolean; at?: number }) {
  const agents = opts.agents ?? { iris: 'a' }
  const probes: string[] = []
  const samples: string[] = []
  const r = await runSubAgentRotation({
    plans, mainAgentId: 'marveen', mainPlanId: null, nowMs: opts.at ?? Date.now(),
    state: opts.from ?? { activePlanByAgent: { marveen: 'm' }, plans: {} },
    deps: {
      listAgents: () => Object.keys(agents), planOf: (n) => agents[n] ?? null, configUnreadable: () => false, isRemote: () => false, takesPlanToken: () => true, isRunning: () => true,
      readToken: (s) => s,
      probe: (token) => {
        const id = token.replace('S-', '')
        probes.push(id)
        return probePlanUsage(token, { fetchImpl: async () => response(opts.answers[id] ?? CALM) })
      },
      paneIdleSamples: async (n) => { samples.push(n); return [!opts.busy] }, warn: () => {},
    },
  })
  return { ...r, probes, samples }
}

beforeEach(() => {
  isolated = '1'
  subPlanIds = new Set()
  subStage = (s) => s
  plans = [plan('m'), plan('a'), plan('b')]
  state = { activePlanByAgent: { marveen: 'a' }, plans: {} }
})

const rejected: Answer = { seven: { pct: 100, status: 'rejected' }, overall: 'rejected', http: 429 }
const WEEKLY97: Answer = { seven: { pct: 97, status: 'allowed_warning' }, overall: 'allowed_warning' }

describe('the measured cases: a high weekly window switches with and without a 5h window', () => {
  const cases: Array<[string, Answer]> = [
    ['weekly 97%, 5h 10%', { ...WEEKLY97, five: { pct: 10 } }],
    ['weekly 97%, no 5h window', WEEKLY97],
    ['weekly 100% still allowed, no 5h window', { seven: { pct: 100, status: 'allowed_warning' }, overall: 'allowed_warning' }],
    ['weekly rejected (429), no 5h window', rejected],
    ['weekly rejected (429), 5h 10%', { ...rejected, five: { pct: 10 } }],
  ]
  it.each(cases)('main agent, %s: ROTATE', async (_n, a) => {
    const lines = await mainTick(a)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^ROTATE agent=marveen target=\S+ .*trigger=7d/)
  })
  it.each(cases)('sub-agent, %s: SUBAGENT_ROTATE', async (_n, a) => {
    const { lines } = await subTick({ answers: { a } })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^SUBAGENT_ROTATE agent=iris target=b .*trigger=7d/)
  })
})

describe('the weekly window alone keeps the same thresholds', () => {
  const at = (pct: number, inSec?: number): Answer => ({ seven: { pct, ...(inSec ? { inSec } : {}) } })
  it.each([
    ['89%', at(89), false],
    ['90%', at(90), true],
    ['95%, 20 minutes before the reset', at(95, 20 * 60), false],
    ['95%, 40 minutes before the reset', at(95, 40 * 60), true],
  ] as Array<[string, Answer, boolean]>)('%s: switches=%s', async (_n, a, switches) => {
    expect((await mainTick(a)).length).toBe(switches ? 1 : 0)
    expect((await subTick({ answers: { a } })).lines.length).toBe(switches ? 1 : 0)
  })
})

describe('a missing window stays missing', () => {
  it('main agent: the state has no five_hour, the line carries the weekly numbers', async () => {
    const [line] = await mainTick(WEEKLY97)
    expect(Object.keys(state.plans.a.windows)).toEqual(['seven_day'])
    expect(line).toContain(' currentPct=97 resetsInMin=4320 trigger=7d sevenDayPct=97 ')
  })
  it('a quiet tick records it the same way', async () => {
    expect(await mainTick({ seven: { pct: 50 } })).toEqual([])
    expect(Object.keys(state.plans.a.windows)).toEqual(['seven_day'])
  })
  it('sub-agent: the same', async () => {
    const r = await subTick({ answers: { a: WEEKLY97 } })
    expect(Object.keys(r.state.plans.a.windows)).toEqual(['seven_day'])
    expect(r.lines[0]).toContain(' currentPct=97 resetsInMin=4320 trigger=7d ')
  })
  it('the no-pressure reason names only the known windows', () => {
    const w = { usedPercent: 40, resetsAt: Math.floor(Date.now() / 1000) + H }
    const reason = (input: object) => decideRotationAction({ activePlanId: 'a', candidates: [], nowMs: Date.now(), ...input }).reason
    expect(reason({ activeSevenDay: w })).toBe('pressure:7d=40%')
    expect(reason({ activeFiveHour: w })).toBe('pressure:5h=40%')
    expect(reason({ activeFiveHour: w, activeSevenDay: w })).toBe('pressure:5h=40%,7d=40%')
  })
  it('with a 5h window the line still shows the 5h numbers', async () => {
    const [line] = await mainTick({ ...WEEKLY97, five: { pct: 10 } })
    expect(line).toContain(' currentPct=10 resetsInMin=180 trigger=7d sevenDayPct=97 ')
  })
})

describe('neither window: no reading, silence as before', () => {
  it('main agent and sub-agent', async () => {
    expect(activeReadingFromProbe({ fiveHour: null, sevenDay: null }, 'probe')).toBeNull()
    expect(await mainTick({ overall: 'allowed' })).toEqual([])
    expect((await subTick({ answers: { a: { overall: 'allowed' } } })).lines).toEqual([])
  })
})

describe('a 429 without a 5h window: one rule for both', () => {
  it('only the overall status rejected, a calm weekly window: exhausted', async () => {
    const a: Answer = { seven: { pct: 50 }, overall: 'rejected', http: 429 }
    expect((await mainTick(a))[0]).toMatch(/^ROTATE /)
    expect((await subTick({ answers: { a } })).lines[0]).toMatch(/^SUBAGENT_ROTATE /)
  })
  it('nothing rejected: the weekly window decides', async () => {
    const a = (pct: number): Answer => ({ seven: { pct }, overall: 'allowed', http: 429 })
    expect(await mainTick(a(50))).toEqual([])
    expect((await mainTick(a(95)))[0]).toMatch(/^ROTATE /)
    expect((await subTick({ answers: { a: a(50) } })).lines).toEqual([])
    expect((await subTick({ answers: { a: a(95) } })).lines[0]).toMatch(/^SUBAGENT_ROTATE /)
  })
  it('sub-agent, no headers at all: silent once, a switch on the next tick, at once on a long retry-after', async () => {
    const burst: Answer = { http: 429, retryAfter: 30 }
    const first = await subTick({ answers: { a: burst } })
    expect(first.lines).toEqual([])
    const second = await subTick({ answers: { a: burst }, from: first.state, at: Date.now() + 10 * 60_000 })
    expect(second.lines[0]).toMatch(/^SUBAGENT_ROTATE /)
    expect((await subTick({ answers: { a: { http: 429, retryAfter: 40 * 60 } } })).lines[0]).toMatch(/^SUBAGENT_ROTATE /)
  })
  it('two sub-agents on one plan are measured once, and one burst 429 is not "twice in a row"', async () => {
    const r = await subTick({ answers: { a: { http: 429, retryAfter: 30 } }, agents: { iris: 'a', zara: 'a' } })
    expect(r.probes).toEqual(['a'])
    expect(r.lines).toEqual([])
  })
})

describe('the main agent on the same plan as a sub-agent (Dani 51181)', () => {
  it('a short 429 the sub-agent recorded in this tick is not the main agent\'s previous one; the next tick\'s is', async () => {
    subPlanIds = new Set(['a'])
    let stages = 0
    subStage = (s) => {
      stages++
      return { ...s, plans: { ...s.plans, a: { observedAt: 0, source: 'probe', windows: {}, lastProbe: { at: Date.now(), ok: false, error: 'rate_limited', httpStatus: 429, headerless: true } } } }
    }
    const burst: Answer = { http: 429, retryAfter: 30 }
    expect(await mainTick(burst)).toEqual([])
    expect(state.plans.a.lastProbe).toMatchObject({ error: 'rate_limited', headerless: true })
    expect((await mainTick(burst))[0]).toMatch(/^ROTATE agent=marveen target=\S+ /)
    expect(stages).toBe(2)
  })
})

describe('the sub-agent stage\'s own rules without a 5h window', () => {
  const now = Date.now()
  const obs = (windows: Record<string, { usedPercent: number; resetsAt: number }>, ageMs = 60_000) => ({ observedAt: now - ageMs, source: 'probe', windows })
  const w = (usedPercent: number) => ({ usedPercent, resetsAt: Math.floor(now / 1000) + 9 * H })
  it('a fresh weekly reading below the gate is reused, at the gate or old it is not', () => {
    expect(reusesLastReading(obs({ seven_day: w(IDLE_PROBE_GATE.sevenDayPercent - 1) }), now)).toBe(true)
    expect(reusesLastReading(obs({ seven_day: w(IDLE_PROBE_GATE.sevenDayPercent) }), now)).toBe(false)
    expect(reusesLastReading(obs({ seven_day: w(10) }, SUBAGENT_QUIET_PROBE_MS), now)).toBe(false)
    expect(reusesLastReading(obs({}), now)).toBe(false)
    expect(reusesLastReading(obs({ five_hour: w(10), seven_day: w(IDLE_PROBE_GATE.sevenDayPercent) }), now)).toBe(false)
  })
  it('near the weekly limit the idle plans are measured first; below it they are not', async () => {
    expect((await subTick({ answers: { a: { seven: { pct: IDLE_PROBE_GATE.sevenDayPercent } } } })).probes).toEqual(['a', 'b'])
    expect((await subTick({ answers: { a: { seven: { pct: IDLE_PROBE_GATE.sevenDayPercent - 1 } } } })).probes).toEqual(['a'])
    expect((await subTick({ answers: { a: { five: { pct: IDLE_PROBE_GATE.fiveHourPercent } } } })).probes).toEqual(['a', 'b'])
    expect(activeReadingNearLimit({ source: 'probe', sevenDay: w(IDLE_PROBE_GATE.sevenDayPercent) }, now)).toBe(true)
    expect(activeReadingNearLimit({ source: 'probe', sevenDay: w(IDLE_PROBE_GATE.sevenDayPercent - 1) }, now)).toBe(false)
  })
  it('a spent week does not wait for a busy pane, a nearly spent one does', async () => {
    expect(windowSpent({ source: 'probe', sevenDay: w(100) }, now)).toBe(true)
    expect(windowSpent({ source: 'probe', sevenDay: w(97) }, now)).toBe(false)
    const spent = await subTick({ answers: { a: rejected }, busy: true })
    expect(spent.lines[0]).toMatch(/^SUBAGENT_ROTATE /)
    expect(spent.samples).toEqual([])
    const busy = await subTick({ answers: { a: WEEKLY97 }, busy: true })
    expect(busy.lines).toEqual([])
    expect(busy.state.subAgents?.iris?.deferrals).toBe(1)
  })
  it('NO_ALTERNATIVE is printed once per weekly window', async () => {
    plans = [plan('m'), plan('a')]
    const seven = (inSec: number) => ({ answers: { a: { seven: { pct: 97, inSec } } } })
    vi.useFakeTimers({ now, toFake: ['Date'] })
    try {
      const first = await subTick(seven(9 * H))
      expect(first.lines[0]).toMatch(/^SUBAGENT_NO_ALTERNATIVE agent=iris .*trigger=7d/)
      expect(first.state.subAgents?.iris?.notice).toBe(`7d:-:${Math.floor(now / 1000) + 9 * H}`)
      expect((await subTick({ ...seven(9 * H), from: first.state })).lines).toEqual([])
      expect((await subTick({ ...seven(20 * H), from: first.state })).lines).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
})

describe('the host login (usage-collect.py) decides on the weekly window too, from a trusted source only', () => {
  const nowMs = Date.UTC(2026, 11, 23, 5, 0, 0)
  const raw = (source: string, windows: object) => ({ generated_at: new Date(nowMs).toISOString(), claude: { provider: 'claude', source, ok: true, windows } })
  const seven = (pct: number) => ({ seven_day: { used_percent: pct, resets_at: nowMs / 1000 + 9 * H } })
  const decide = (usageCollectRaw: unknown) =>
    decideAndRecord({ agentId: 'marveen', plans, state: { activePlanByAgent: { marveen: 'a' }, plans: {} }, usageCollectRaw, nowMs })
  it('only the weekly window', () => {
    expect(activeReadingFromUsageCollect(raw('authoritative', seven(97)))).toEqual({ source: 'authoritative', sevenDay: { usedPercent: 97, resetsAt: nowMs / 1000 + 9 * H } })
    const r = decide(raw('authoritative', seven(97)))
    expect(r.printLine).toMatch(/^ROTATE .*trigger=7d/)
    expect(Object.keys(r.nextState!.plans.a.windows)).toEqual(['seven_day'])
    expect(decide(raw('authoritative', seven(89))).printLine).toBeNull()
  })
  it('an estimate, or no window at all: silence', () => {
    expect(decide(raw('estimate', seven(97)))).toEqual({ printLine: null, nextState: null })
    expect(decide(raw('authoritative', {}))).toEqual({ printLine: null, nextState: null })
  })
})

describe('a plan without a 5h window as the target', () => {
  const nowMs = Date.now()
  const nowS = Math.floor(nowMs / 1000)
  const candidate = (id: string, seven: number, five?: number) => candidateFromObservation(id, { observedAt: nowMs, windows: {
    ...(five === undefined ? {} : { five_hour: { usedPercent: five, resetsAt: nowS + 2 * H } }), seven_day: { usedPercent: seven, resetsAt: nowS + 72 * H },
  } }, nowMs)
  it('allowed while its week allows it', () => {
    expect(candidate('w', 89)).not.toBeNull()
    expect(candidate('w', 90)).toBeNull()
  })
  it('gets no advantage from the missing window: the same week is a tie, decided by the id', () => {
    for (const [weeklyOnly, both] of [['x', 'y'], ['y', 'x']]) {
      expect(pickRotationTarget([candidate(weeklyOnly, 40)!, candidate(both, 40, 10)!], 'a')).toBe('x')
    }
  })
  it('a plan whose 5h window resets sooner still goes first, and the emptier week wins when both are tight', () => {
    expect(pickRotationTarget([candidate('w', 40)!, candidate('z', 40, 60)!], 'a')).toBe('z')
    expect(pickRotationTarget([candidate('w', 89)!, candidate('z', 86, 10)!], 'a')).toBe('z')
  })
})

describe('the last-resort header reading (claude-ratelimit-reading.ts) keeps asking for a 5h window', () => {
  const read = async (a: Answer) => readingFromProbe(await probePlanUsage('t', { fetchImpl: async () => response(a) }), Date.now())
  it('a 200 with only the weekly window is no reading, however high', async () => {
    expect(await read(WEEKLY97)).toEqual({ ok: false, reason: 'no 5h window in the rate-limit headers' })
  })
  it('a 429 with only a weekly window that is not rejected is no reading', async () => {
    expect(await read({ seven: { pct: 97 }, overall: 'allowed', http: 429 })).toEqual({ ok: false, reason: 'rate_limited (HTTP 429)' })
  })
  it('a rejected week is still the exhausted reading', async () => {
    const r = await read(rejected)
    expect(r.ok && r.windows.five_hour).toMatchObject({ used_percent: 100, status: 'rejected' })
  })
})
