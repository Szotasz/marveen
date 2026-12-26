// FALLBACKWEEKLY1223: a weekly limit outlives the revert window (330 minutes), so a downgraded agent went back to its first
// model, met the limit again and stepped down again, with two restarts per window until the weekly reset. The runner's own
// per-agent step is driven here through whole weeks, on a pane that answers for the model the agent runs on.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = mkdtempSync(join(tmpdir(), 'fallback-weekly-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: ROOT, STORE_DIR: join(ROOT, 'store') }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
const h = vi.hoisted(() => ({ pane: (): string => '', restarts: 0, spent: (_plan: string, _nowMs: number): boolean => true }))
// The plan's measured week is spent, unless a test says otherwise; "the plan's own measurement" below runs the real one.
vi.mock('../web/weekly-spent.js', () => ({ weeklyMeasuredSpent: (plan: string, nowMs: number) => h.spent(plan, nowMs) }))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  agentRunState: () => 'running',
  capturePane: () => h.pane(),
  restartAgentProcess: async () => { h.restarts++ },
}))
vi.mock('../web/channel-monitor.js', async (orig) => ({
  ...(await orig<typeof import('../web/channel-monitor.js')>()),
  hardRestartMarveenChannels: async () => { h.restarts++; return { ok: true } },
}))

const cfg = await import('../web/agent-config.js')
const { modelFallbackIoForTest: io, weeklyResetAt } = await import('../web/model-fallback-runner.js')
const { decideModelAction } = await import('../model-fallback.js')
const { settleLatestModel } = await import('../web/latest-model.js')
const { settleLatestModelForStart } = await import('../web/latest-model-notify.js')
const { _mainModelIoForTest, readModelFor: readModel } = await import('../web/model-fallback-runner.js')
const plans = await import('../web/claude-plans-state.js')
const { agentPlanKey } = await import('../web/agent-plan-key.js')
const { weeklyMeasuredSpent, WEEKLY_SPENT_PCT } = await vi.importActual<typeof import('../web/weekly-spent.js')>('../web/weekly-spent.js')
const { MAIN_AGENT_ID } = await import('../config.js')

const OPUS = 'claude-opus-4-8'
const SONNET = 'claude-sonnet-5'
const HAIKU = 'claude-haiku-4-5'
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const WINDOW = 330 * MIN
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const NOW = new Date(2026, 11, 7, 10, 0).getTime() // Monday; no clock change in the weeks after it
const RESET = new Date(2026, 11, 12, 6, 0).getTime() // Saturday

const WEEKLY = "You've hit your weekly limit · resets Dec 12, 6am"
const pane = (banner = '') => [
  ...(banner ? [`  ⎿  ${banner}`, ''] : ['● Done.', '']),
  '────────────────────────────────────────', '❯ ', '────────────────────────────────────────', '  ? for shortcuts',
].join('\n')

const pathOf = (name: string) => join(ROOT, 'agents', name, 'agent-config.json')
const seed = (name: string, config: unknown) => {
  mkdirSync(join(ROOT, 'agents', name), { recursive: true })
  writeFileSync(pathOf(name), JSON.stringify(config))
}
const model = (name = 'a') => cfg.readAgentModel(name)
const record = () => JSON.parse(readFileSync(pathOf('a'), 'utf8')).latestModel
/** The sweep before the limit: the agent waits for work, no banner on its pane. */
async function seenClear(at: number, name = 'a'): Promise<void> {
  const limited = h.pane
  h.pane = () => pane()
  await io.checkAgent(name, at, WINDOW, [OPUS, SONNET])
  h.pane = limited
}
/** Sweeps every ten minutes over [from, to); the times at which the agent was restarted, with the model after it. A run
 *  from NOW begins on an agent seen without a banner. */
async function run(from: number, to: number, name = 'a', chain = [OPUS, SONNET]): Promise<Array<[number, string]>> {
  if (from === NOW) await seenClear(NOW - 10 * MIN, name)
  const switches: Array<[number, string]> = []
  for (let t = from; t < to; t += 10 * MIN) {
    now = t
    const before = h.restarts
    await io.checkAgent(name, t, WINDOW, chain)
    if (h.restarts !== before) switches.push([t, readModel(name)])
  }
  return switches
}
let now = NOW

const plansState = (state: unknown) => {
  mkdirSync(join(ROOT, 'store'), { recursive: true })
  writeFileSync(plans.CLAUDE_PLANS_STATE_PATH, typeof state === 'string' ? state : JSON.stringify(state))
}
const fleetOn = (fleetPlanId: string) => plansState({ activePlanByAgent: {}, plans: {}, fleet: { fleetPlanId, rotatedAt: 1, outcome: 'rotated' } })

beforeEach(() => {
  rmSync(join(ROOT, 'store'), { recursive: true, force: true })
  mkdirSync(join(ROOT, '.claude'), { recursive: true })
  io.reset()
  h.restarts = 0
  h.pane = () => pane()
  h.spent = () => true
  seed('a', { model: OPUS })
})

describe('a weekly limit', () => {
  it('one step down, and back only after the printed reset', async () => {
    h.pane = () => pane(model() === OPUS && now < RESET ? WEEKLY : '')
    expect(await run(NOW, RESET + DAY)).toEqual([[NOW, SONNET], [RESET, OPUS]])
  })

  it('a reset sooner than the window: the window stays as it is today', async () => {
    const soon = NOW + 2 * HOUR
    h.pane = () => pane(model() === OPUS && now < soon ? "You've hit your weekly limit · resets 12pm" : '')
    expect(await run(NOW, NOW + DAY)).toEqual([[NOW, SONNET], [NOW + WINDOW, OPUS]])
  })

  it('no readable reset: back after the window, as today', async () => {
    for (const banner of ["You've hit your weekly limit", "You've hit your weekly limit · resets soon", "You've hit your weekly limit · resets Dec 12, 6am (Mars/Base)"]) {
      io.reset()
      seed('a', { model: OPUS })
      h.pane = () => pane(model() === OPUS ? banner : '')
      expect((await run(NOW, NOW + 7 * HOUR)).map(([t, m]) => [t - NOW, m]), banner).toEqual([[0, SONNET], [WINDOW, OPUS], [WINDOW + 10 * MIN, SONNET]])
    }
  })

  it('the last model of the chain shows a limit too: still no way back before the reset', async () => {
    h.pane = () => pane(now < RESET ? WEEKLY : '')
    expect(await run(NOW, RESET + DAY, 'a', [OPUS, SONNET, HAIKU])).toEqual([[NOW, SONNET], [NOW + 10 * MIN, HAIKU], [RESET, OPUS]])
  })

  it('a session limit on the next model does not forget the weekly one of the first', async () => {
    h.pane = () => pane(now >= RESET ? '' : model() === OPUS ? WEEKLY : model() === SONNET ? "You've hit your session limit · resets 1pm" : '')
    expect(await run(NOW, RESET + HOUR, 'a', [OPUS, SONNET, HAIKU])).toEqual([[NOW, SONNET], [NOW + 10 * MIN, HAIKU], [RESET, OPUS]])
  })

  it('an old line left on the pane after the reset holds nothing: today\'s window', async () => {
    // --continue draws the old line again; a bare hour would read as tomorrow's, every day.
    h.pane = () => pane("You've hit your weekly limit · resets 6am")
    const reset = new Date(2026, 11, 8, 6, 0).getTime()
    const s = await run(NOW, reset + DAY)
    expect(s.slice(0, 4)).toEqual([[NOW, SONNET], [reset, OPUS], [reset + 10 * MIN, SONNET], [reset + 10 * MIN + WINDOW, OPUS]])
  })

  it('a line that was there when the dashboard started holds nothing, and neither does a busy pane without one', async () => {
    h.pane = () => pane(model() === OPUS && now < NOW + HOUR ? WEEKLY : '')
    const from = NOW + 10 * MIN
    expect(await run(from, RESET + DAY)).toEqual([[from, SONNET], [from + WINDOW, OPUS]])
    io.reset()
    seed('a', { model: OPUS })
    const limited = h.pane
    h.pane = () => pane().replace('? for shortcuts', '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt')
    await io.checkAgent('a', NOW, WINDOW, [OPUS, SONNET])
    h.pane = limited
    expect(await run(from, RESET + DAY)).toEqual([[from, SONNET], [from + WINDOW, OPUS]])
  })

  it('the next week\'s limit is waited for again', async () => {
    const next = RESET + 7 * DAY
    h.pane = () => pane(model() !== OPUS ? '' : now < RESET ? WEEKLY : now >= RESET + 2 * DAY && now < next ? "You've hit your weekly limit · resets Dec 19, 6am" : '')
    expect(await run(NOW, next + DAY)).toEqual([[NOW, SONNET], [RESET, OPUS], [RESET + 2 * DAY, SONNET], [next, OPUS]])
  })

  it('back on the first model by hand, then a session limit: the old weekly reset is not used', async () => {
    for (const restarted of [false, true]) {
      io.reset()
      seed('a', { model: OPUS })
      h.pane = () => pane(model() === OPUS ? WEEKLY : '')
      await run(NOW, NOW + HOUR)
      if (restarted) io.reset()
      cfg.writeAgentModel('a', OPUS)
      h.pane = () => pane(model() === OPUS && now < NOW + 3 * HOUR ? "You've hit your session limit · resets 1pm" : '')
      expect(await run(NOW + 2 * HOUR, NOW + DAY), String(restarted)).toEqual([[NOW + 2 * HOUR, SONNET], [NOW + 2 * HOUR + WINDOW, OPUS]])
    }
  })
})

describe('every other limit is as before', () => {
  it('session, usage and extra usage: back after the window, whatever reset they print', async () => {
    for (const banner of ["You've hit your session limit · resets Dec 12, 6am", 'Usage limit reached · resets Dec 12, 6am', "You're out of extra usage · resets Dec 12, 6am"]) {
      io.reset()
      h.restarts = 0
      seed('a', { model: OPUS })
      h.pane = () => pane(model() === OPUS && now < NOW + HOUR ? banner : '')
      expect(await run(NOW, NOW + DAY), banner).toEqual([[NOW, SONNET], [NOW + WINDOW, OPUS]])
    }
  })
})

describe('an agent on "always the newest Opus"', () => {
  beforeEach(() => seed('a', { model: 'latest:opus', latestModel: { choice: 'latest:opus', model: 'claude-opus-5' } }))

  it('the reset is kept beside the choice, so a dashboard restart does not lose it', async () => {
    h.pane = () => pane(WEEKLY)
    await run(NOW, NOW + 10 * MIN)
    expect(record().fallback).toEqual({ model: SONNET, at: NOW, until: RESET, plan: '' })
    io.reset()
    h.pane = () => pane()
    expect((await run(NOW + HOUR, RESET + HOUR)).map(([t]) => t)).toEqual([RESET])
    expect(record().fallback).toBeUndefined()
  })

  it('the owner picks the model again within the week: the same limit is waited for again', async () => {
    h.pane = () => pane(model() !== SONNET && now < RESET ? WEEKLY : '')
    await run(NOW, NOW + HOUR)
    cfg.writeAgentModel('a', 'latest:opus')
    expect(record()?.fallback).toBeUndefined()
    expect((await run(NOW + DAY, RESET + HOUR)).map(([t]) => t)).toEqual([NOW + DAY, RESET])
  })

  it('a session limit on the next model keeps the weekly reset in the record', async () => {
    h.pane = () => pane(now >= RESET ? '' : model() === SONNET ? "You've hit your session limit · resets 1pm" : model() === HAIKU ? '' : WEEKLY)
    expect((await run(NOW, RESET + HOUR, 'a', [OPUS, SONNET, HAIKU])).map(([t]) => t)).toEqual([NOW, NOW + 10 * MIN, RESET])
  })

  it('its own start keeps the lower model until the reset too', () => {
    const rec = { choice: 'latest:opus' as const, model: 'claude-opus-5', fallback: { model: SONNET, at: NOW, until: RESET, plan: 'p1' } }
    const start = (t: number, plan: string | null = 'p1', spent = true) => settleLatestModel('latest:opus', rec, { cliVersion: null, now: t, revertAfterMs: WINDOW, plan: () => plan, spent: () => spent })
    expect(start(NOW + WINDOW)).toBe(rec)
    expect(start(RESET - 1)).toBe(rec)
    expect(start(RESET).fallback).toBeUndefined()
    // Another plan, or one that cannot be read: the window alone.
    for (const plan of ['p2', '', null]) {
      expect(start(NOW + WINDOW - 1, plan)).toBe(rec)
      expect(start(NOW + WINDOW, plan).fallback, String(plan)).toBeUndefined()
    }
    expect(start(NOW + WINDOW - 1, 'p1', false)).toBe(rec)
    expect(start(NOW + WINDOW, 'p1', false).fallback, 'its week is not measured spent').toBeUndefined()
  })

  it('a record without the reset, or with a damaged one, keeps the window', async () => {
    for (const [until, plan] of [[undefined, ''], ['soon', ''], [null, ''], [RESET, undefined], [RESET, 7], [NOW + 7 * DAY + 1, '']]) {
      io.reset()
      seed('a', { model: 'latest:opus', latestModel: { choice: 'latest:opus', model: 'claude-opus-5', fallback: { model: SONNET, at: NOW, until, plan } } })
      expect(cfg.readAgentLatestRecord('a')?.fallback).toEqual({ model: SONNET, at: NOW })
      expect((await run(NOW + HOUR, NOW + DAY)).map(([t]) => t - NOW), String(until)).toEqual([HOUR + Math.ceil((WINDOW - HOUR) / (10 * MIN)) * 10 * MIN])
    }
    const week = { model: SONNET, at: NOW, until: NOW + 7 * DAY, plan: '' }
    seed('a', { model: 'latest:opus', latestModel: { choice: 'latest:opus', model: 'claude-opus-5', fallback: week } })
    expect(cfg.readAgentLatestRecord('a')?.fallback, 'a week at most').toEqual(week)
  })
})

describe('a switch of the plan ends the wait (Samu, #3877)', () => {
  // The switched agent is on its new plan's fresh limits; the old line may still be on the pane (--continue).
  const cases: Array<[string, string, unknown, (plan: string) => void]> = [
    ['a sub-agent on its own plan', 'a', { model: OPUS, claudePlan: 'p1' }, (p) => seed('a', { ...JSON.parse(readFileSync(pathOf('a'), 'utf8')), claudePlan: p })],
    ['an agent on the shared token', 'a', { model: OPUS }, fleetOn],
    ['the main agent', MAIN_AGENT_ID, null, (p) => plansState({ activePlanByAgent: { [MAIN_AGENT_ID]: p }, plans: {} })],
  ]
  for (const [label, name, config, setPlan] of cases) {
    const start = () => {
      if (config) seed(name, config)
      else _mainModelIoForTest.writeMainModel(OPUS)
      setPlan('p1')
    }

    it(`${label}: back at the next check, and the old line does not hold it again`, async () => {
      for (const banner of [WEEKLY, "You've hit your weekly limit · resets 6am"]) {
        io.reset()
        start()
        h.pane = () => pane(readModel(name) === OPUS ? banner : '')
        expect(await run(NOW, NOW + 6 * HOUR, name)).toEqual([[NOW, SONNET]])
        setPlan('p2')
        h.pane = () => pane(banner)
        const back = NOW + 6 * HOUR
        expect(await run(back, back + 8 * HOUR, name), banner).toEqual([[back, OPUS], [back + 10 * MIN, SONNET], [back + 10 * MIN + WINDOW, OPUS], [back + 20 * MIN + WINDOW, SONNET]])
      }
    })

    it(`${label}: switched before the first check, the old plan's line holds nothing`, async () => {
      for (const restarted of [false, true]) {
        io.reset()
        start()
        await seenClear(NOW - 10 * MIN, name)
        if (restarted) io.reset()
        setPlan('p2')
        h.pane = () => pane(readModel(name) === OPUS && now < NOW + HOUR ? WEEKLY : '')
        const from = NOW + 10 * MIN
        expect(await run(from, RESET + DAY, name), String(restarted)).toEqual([[from, SONNET], [from + WINDOW, OPUS]])
      }
    })

    it(`${label}: switched before the first check, then a real limit of the new plan is waited for`, async () => {
      start()
      await seenClear(NOW - 10 * MIN, name)
      setPlan('p2')
      await seenClear(NOW, name)
      // The same hour as the old plan's reset would have had: the line is new on this plan all the same.
      h.pane = () => pane(readModel(name) === OPUS && now < RESET ? WEEKLY : '')
      expect(await run(NOW + 10 * MIN, RESET + DAY, name)).toEqual([[NOW + 10 * MIN, SONNET], [RESET, OPUS]])
    })

    it(`${label}: the same plan throughout waits for the reset`, async () => {
      start()
      h.pane = () => pane(readModel(name) === OPUS && now < RESET ? WEEKLY : '')
      expect(await run(NOW, RESET + DAY, name)).toEqual([[NOW, SONNET], [RESET, OPUS]])
    })
  }

  it('after the way back, a weekly limit of the new plan is waited for, at the old one\'s hour too', async () => {
    const back = NOW + 6 * HOUR
    for (const [reset2, printed] of [[new Date(2026, 11, 10, 14, 0).getTime(), 'Dec 10, 2pm'], [new Date(2026, 11, 10, 6, 0).getTime(), 'Dec 10, 6am']] as const) {
      io.reset()
      seed('a', { model: OPUS, claudePlan: 'p1' })
      h.pane = () => pane(model() === OPUS ? WEEKLY : '')
      await run(NOW, back)
      seed('a', { model: SONNET, claudePlan: 'p2' })
      h.pane = () => pane(model() === OPUS && now < reset2 ? `You've hit your weekly limit · resets ${printed}` : '')
      expect(await run(back, reset2 + HOUR), printed).toEqual([[back, OPUS], [back + 10 * MIN, SONNET], [reset2, OPUS]])
    }
  })

  it('an agent on "always the newest Opus": the next check goes back after the switch', async () => {
    seed('a', { model: 'latest:opus', claudePlan: 'p1' })
    h.pane = () => pane(model() === SONNET ? '' : WEEKLY)
    await run(NOW, NOW + 6 * HOUR)
    expect(record().fallback).toEqual({ model: SONNET, at: NOW, until: RESET, plan: 'p1' })
    seed('a', { ...JSON.parse(readFileSync(pathOf('a'), 'utf8')), claudePlan: 'p2' })
    h.pane = () => pane()
    expect((await run(NOW + 6 * HOUR, NOW + DAY)).map(([t]) => t)).toEqual([NOW + 6 * HOUR])
    expect(record().fallback).toBeUndefined()
  })

  it('an agent on "always the newest Opus": its own start leaves the fallback after the switch', async () => {
    const latest = { choice: 'latest:opus', model: 'claude-opus-5', fallback: { model: SONNET, at: Date.now() - 7 * HOUR, until: Date.now() + 3 * DAY, plan: 'p1' } }
    seed('a', { model: 'latest:opus', claudePlan: 'p1', latestModel: latest })
    settleLatestModelForStart('a', () => null)
    expect(model()).toBe(SONNET)
    seed('a', { model: 'latest:opus', claudePlan: 'p2', latestModel: latest })
    settleLatestModelForStart('a', () => null)
    expect(model()).toBe('claude-opus-5')
  })

  it('a plan that cannot be read holds nothing', async () => {
    plansState('{broken')
    h.pane = () => pane(model() === OPUS && now < NOW + HOUR ? WEEKLY : '')
    expect(await run(NOW, NOW + DAY)).toEqual([[NOW, SONNET], [NOW + WINDOW, OPUS]])
    // Readable at the step down, not any more later.
    io.reset()
    rmSync(join(ROOT, 'store'), { recursive: true, force: true })
    seed('a', { model: OPUS })
    await run(NOW, NOW + HOUR)
    plansState('{broken')
    expect((await run(NOW + HOUR, NOW + DAY)).map(([t]) => t)).toEqual([NOW + WINDOW])
  })
})

describe('the plan\'s own measurement (WEEKLYBANNERTRUST1223)', () => {
  const sec = (ms: number) => Math.floor(ms / 1000)
  /** The default plan's reading as the status line writes it, a named plan's as the probe records it. */
  const sources: Array<[string, string, (pct: number, at: number, resetsAt?: number) => void]> = [
    ['the default plan', '', (pct, at, resetsAt = RESET) => {
      mkdirSync(join(ROOT, 'store'), { recursive: true })
      writeFileSync(join(ROOT, 'store', '.claude-rate-limits.json'), JSON.stringify({ written_at: sec(at), rate_limits: { seven_day: { used_percentage: pct, resets_at: sec(resetsAt) } } }))
    }],
    ['a named plan', 'p1', (pct, at, resetsAt = RESET) => plansState({ activePlanByAgent: {}, plans: { p1: { observedAt: at, source: 'probe', windows: { seven_day: { usedPercent: pct, resetsAt: sec(resetsAt) } } } } })],
  ]
  for (const [label, plan, measured] of sources) {
    const config = plan ? { model: OPUS, claudePlan: plan } : { model: OPUS }
    /** `reading`: what was measured last, at each check; null: nothing. */
    const week = async (reading: (t: number) => [number, number, number?] | null) => {
      seed('a', config)
      h.spent = (p, t) => {
        rmSync(join(ROOT, 'store'), { recursive: true, force: true })
        const r = reading(t)
        if (r) measured(...r)
        return weeklyMeasuredSpent(p, t)
      }
      h.pane = () => pane(model() === OPUS && now < NOW + HOUR ? WEEKLY : '')
      return run(NOW, RESET + HOUR)
    }
    const today = [[NOW, SONNET], [NOW + WINDOW, OPUS]]

    it(`${label}: a spent week agrees with the line, the reset is waited for`, async () => {
      expect(await week((t) => [100, t])).toEqual([[NOW, SONNET], [RESET, OPUS]])
      io.reset()
      expect(await week((t) => [WEEKLY_SPENT_PCT, t - 5 * HOUR]), 'measured some hours ago').toEqual([[NOW, SONNET], [RESET, OPUS]])
    })

    it(`${label}: a week that is not spent contradicts it, back after the window`, async () => {
      expect(await week((t) => [40, t])).toEqual(today)
      io.reset()
      expect(await week((t) => [WEEKLY_SPENT_PCT - 1, t])).toEqual(today)
    })

    it(`${label}: no measurement, or only an old one, back after the window`, async () => {
      expect(await week(() => null)).toEqual(today)
      io.reset()
      expect(await week((t) => [100, t - 7 * HOUR])).toEqual(today)
    })

    it(`${label}: the last measurement from before the limit does not decide, the one at the window's end does`, async () => {
      expect(await week((t) => (t < NOW + HOUR ? [90, t] : [100, t]))).toEqual([[NOW, SONNET], [RESET, OPUS]])
    })

    it(`${label}: the measured week ends sooner than the line says, back then`, async () => {
      const ends = NOW + 2 * DAY
      expect(await week((t) => [100, t, ends])).toEqual([[NOW, SONNET], [ends, OPUS]])
    })

    it(`${label}: only its own week counts`, () => {
      const other = plan ? '' : 'p1'
      measured(100, NOW)
      expect([weeklyMeasuredSpent(plan, NOW), weeklyMeasuredSpent(other, NOW)]).toEqual([true, false])
    })
  }

  for (const [label, config] of [['a fixed model', { model: OPUS, claudePlan: 'p1' }], ['"always the newest Opus"', { model: 'latest:opus', claudePlan: 'p1' }]] as const) {
    const chain = [OPUS, SONNET, HAIKU]
    const onFirst = () => model() !== SONNET && model() !== HAIKU

    it(`${label}: a second step down before the measurement catches up keeps the reset`, async () => {
      for (const second of [WEEKLY, "You've hit your session limit · resets 1pm"]) {
        io.reset()
        seed('a', config)
        h.spent = (_p, t) => t >= NOW + HOUR
        h.pane = () => pane(now >= RESET ? '' : onFirst() ? WEEKLY : model() === SONNET ? second : '')
        const switches = await run(NOW, RESET + DAY, 'a', chain)
        expect(switches.map(([t]) => t), second).toEqual([NOW, NOW + 10 * MIN, RESET])
        expect(onFirst()).toBe(true)
      }
    })

    it(`${label}: a second step down on another plan does not keep the first plan's reset`, async () => {
      seed('a', config)
      h.pane = () => pane(onFirst() && now < NOW + HOUR ? WEEKLY : '')
      await run(NOW, NOW + 10 * MIN, 'a', chain)
      seed('a', { ...JSON.parse(readFileSync(pathOf('a'), 'utf8')), claudePlan: 'p2' })
      const second = NOW + 10 * MIN
      h.pane = () => pane(model() === SONNET ? "You've hit your session limit · resets 1pm" : '')
      expect((await run(second, RESET + DAY, 'a', chain)).map(([t]) => t)).toEqual([second, second + WINDOW])
    })
  }

  it('the start of an agent on "always the newest Opus" asks it too', () => {
    const at = Date.now() - 7 * HOUR
    seed('a', { model: 'latest:opus', claudePlan: 'p1', latestModel: { choice: 'latest:opus', model: 'claude-opus-5', fallback: { model: SONNET, at, until: Date.now() + 3 * DAY, plan: 'p1' } } })
    h.spent = (p) => p !== 'p1'
    settleLatestModelForStart('a', () => null)
    expect(model()).toBe('claude-opus-5')
  })
})

describe('a spent week measured once, its agents idle since (WEEKLYSPENTAGE1223)', () => {
  const sec = (ms: number) => Math.floor(ms / 1000)
  // Older than DEFAULT_MAX_AGE_SEC when the window ends, so what holds from then on is only the new rule.
  const MEASURED = NOW - HOUR
  const today = [[NOW, SONNET], [NOW + WINDOW, OPUS]]
  type Reading = { pct?: number; at?: number; resetsAt?: unknown; source?: string }
  type Store = { login?: boolean; stored?: string | null }
  const write = (r: Reading, s: Store) => {
    plansState({ activePlanByAgent: {}, plans: { p1: { observedAt: r.at ?? MEASURED, source: r.source ?? 'probe',
      windows: { seven_day: { usedPercent: r.pct ?? 100, ...('resetsAt' in r ? (r.resetsAt === undefined ? {} : { resetsAt: r.resetsAt }) : { resetsAt: sec(RESET) }) } } } } })
    const plan = { id: 'p1', label: 'P1', planType: 'personal', channelsAllowed: true }
    writeFileSync(join(ROOT, 'store', 'claude-plans.json'), JSON.stringify([{ ...plan, ...(s.login ? { configDir: join(ROOT, 'login') } : { tokenSecretId: 'claude-plan-token-p1' }) }]))
    // Never decrypted here: only the time of the last write is read.
    const updatedAt = s.stored === undefined ? new Date(NOW - DAY).toISOString() : s.stored
    writeFileSync(join(ROOT, 'store', 'vault.json'), JSON.stringify({ entries: updatedAt === null ? []
      : [{ id: 'claude-plan-token-p1', label: 'P1', encrypted: '', createdAt: new Date(NOW - 30 * DAY).toISOString(), updatedAt }] }))
  }
  const week = async (reading: (t: number) => Reading = () => ({}), store: (t: number) => Store = () => ({})) => {
    io.reset()
    seed('a', { model: OPUS, claudePlan: 'p1' })
    h.spent = (p, t) => {
      rmSync(join(ROOT, 'store'), { recursive: true, force: true })
      write(reading(t), store(t))
      return weeklyMeasuredSpent(p, t)
    }
    h.pane = () => pane(model() === OPUS && now < NOW + HOUR ? WEEKLY : '')
    return run(NOW, RESET + HOUR)
  }

  it('it holds until its own reset, then the first model comes back', async () => {
    expect(await week()).toEqual([[NOW, SONNET], [RESET, OPUS]])
    const sooner = NOW + 2 * DAY
    expect(await week(() => ({ resetsAt: sec(sooner) }))).toEqual([[NOW, SONNET], [sooner, OPUS]])
    expect(await week(() => ({ pct: WEEKLY_SPENT_PCT }))).toEqual([[NOW, SONNET], [RESET, OPUS]])
  })

  it('a newer reading that is not spent ends the wait at once', async () => {
    const newer = NOW + DAY
    expect(await week((t) => (t < newer ? {} : { pct: 3, at: t }))).toEqual([[NOW, SONNET], [newer, OPUS]])
  })

  it('no reset, one already past, or one beyond a week: back after the window', async () => {
    for (const resetsAt of [undefined, null, 'soon', sec(MEASURED) - 1, sec(MEASURED + 7 * DAY) + 1]) {
      expect(await week(() => ({ resetsAt })), String(resetsAt)).toEqual(today)
    }
    expect(await week(() => ({ pct: WEEKLY_SPENT_PCT - 1 }))).toEqual(today)
  })

  it('a reset too far when it was measured does not become a near one by waiting', () => {
    write({ resetsAt: sec(MEASURED + 9 * DAY) }, {})
    expect(weeklyMeasuredSpent('p1', MEASURED + 3 * DAY)).toBe(false)
  })

  it('the plan\'s token stored again after the reading: it is about the old account', async () => {
    const swap = NOW + DAY
    expect(await week(undefined, (t) => ({ stored: new Date(t < swap ? NOW - DAY : swap).toISOString() }))).toEqual([[NOW, SONNET], [swap, OPUS]])
    expect(await week(undefined, () => ({ stored: new Date(MEASURED).toISOString() })), 'in the same moment').toEqual(today)
    expect(await week((t) => ({ at: t < swap ? MEASURED : swap + 5 * MIN }), (t) => ({ stored: new Date(t < swap ? NOW - DAY : swap).toISOString() })),
      'and measured with the new one').toEqual([[NOW, SONNET], [RESET, OPUS]])
  })

  it('no readable time of the token, a login plan, or a reading the probe did not make: back after the window', async () => {
    for (const stored of [null, '', 'yesterday']) expect(await week(undefined, () => ({ stored })), String(stored)).toEqual(today)
    expect(await week(undefined, () => ({ login: true }))).toEqual(today)
    for (const source of ['authoritative', 'authoritative_cached', 'statusline']) expect(await week(() => ({ source })), source).toEqual(today)
  })
})

describe('agentPlanKey', () => {
  it('the three sources, "" for surely none, null when it cannot be told', () => {
    expect(agentPlanKey('a')).toBe('')
    expect(agentPlanKey(MAIN_AGENT_ID)).toBe('')
    plansState({ activePlanByAgent: { [MAIN_AGENT_ID]: 'm1' }, plans: {}, fleet: { fleetPlanId: 'f1', rotatedAt: 1, outcome: 'rotated' } })
    expect([agentPlanKey('a'), agentPlanKey(MAIN_AGENT_ID)]).toEqual(['f1', 'm1'])
    seed('a', { model: OPUS, claudePlan: 'p1' })
    expect(agentPlanKey('a')).toBe('p1')
    // Its own login: no source names its plan, and the shared token's is not its.
    seed('a', { model: OPUS, authMode: 'own_team' })
    expect(agentPlanKey('a')).toBe('')
    plansState('{broken')
    expect([agentPlanKey('a'), agentPlanKey(MAIN_AGENT_ID)]).toEqual(['', null])
    fleetOn('f1')
    writeFileSync(pathOf('a'), '{broken')
    expect(agentPlanKey('a')).toBeNull()
  })
})

describe('weeklyResetAt', () => {
  const at = (banner: string, t = NOW) => weeklyResetAt(pane(banner), t, ZONE)
  it('reads the wordings we know', () => {
    expect(at(WEEKLY)).toBe(RESET)
    expect(at(`You've hit your weekly limit · resets Dec 12, 6am (${ZONE})`)).toBe(RESET)
    expect(at('Weekly limit reached ∙ resets Dec 12, 6am · /upgrade')).toBe(RESET)
    expect(at('Weekly limit reached ∙ resets at 6am')).toBe(new Date(2026, 11, 8, 6, 0).getTime())
  })
  it('only a weekly one, and only a reset within the week ahead', () => {
    expect(at("You've hit your session limit · resets 6am")).toBeNull()
    expect(at('')).toBeNull()
    expect(at("You've hit your weekly limit · resets Dec 30, 6am")).toBeNull()
    // Dated lines already past: the parser reads the older one as next year's.
    expect(at(WEEKLY, RESET + HOUR)).toBeNull()
    expect(at(WEEKLY, RESET + 3 * DAY)).toBeNull()
  })
})

describe('decideModelAction with a hold', () => {
  const f = { chain: [OPUS, SONNET], currentModel: SONNET, downgradedAt: NOW, revertAfterMs: WINDOW }
  it('the later of the window and the hold decides', () => {
    for (const limitDetected of [false, true]) {
      expect(decideModelAction({ ...f, limitDetected, now: RESET - 1, holdUntil: RESET })).toEqual({ kind: 'none' })
      expect(decideModelAction({ ...f, limitDetected, now: RESET, holdUntil: RESET })).toEqual({ kind: 'revert', model: OPUS })
      expect(decideModelAction({ ...f, limitDetected, now: NOW + WINDOW - 1, holdUntil: NOW + HOUR })).toEqual({ kind: 'none' })
      expect(decideModelAction({ ...f, limitDetected, now: NOW + WINDOW, holdUntil: null })).toEqual({ kind: 'revert', model: OPUS })
    }
  })
})
