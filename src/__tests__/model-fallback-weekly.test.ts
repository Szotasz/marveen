// FALLBACKWEEKLY1223: a weekly limit outlives the revert window (330 minutes), so a downgraded agent went back to its first
// model, met the limit again and stepped down again, with two restarts per window until the weekly reset. The runner's own
// per-agent step is driven here through whole weeks, on a pane that answers for the model the agent runs on.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = mkdtempSync(join(tmpdir(), 'fallback-weekly-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
const h = vi.hoisted(() => ({ pane: (): string => '', restarts: 0 }))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  agentRunState: () => 'running',
  capturePane: () => h.pane(),
  restartAgentProcess: async () => { h.restarts++ },
}))

const cfg = await import('../web/agent-config.js')
const { modelFallbackIoForTest: io, weeklyResetAt } = await import('../web/model-fallback-runner.js')
const { decideModelAction } = await import('../model-fallback.js')
const { settleLatestModel } = await import('../web/latest-model.js')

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
/** Sweeps every ten minutes over [from, to); the times at which the agent was restarted, with the model after it. */
async function run(from: number, to: number, name = 'a', chain = [OPUS, SONNET]): Promise<Array<[number, string]>> {
  const switches: Array<[number, string]> = []
  for (let t = from; t < to; t += 10 * MIN) {
    now = t
    const before = h.restarts
    await io.checkAgent(name, t, WINDOW, chain)
    if (h.restarts !== before) switches.push([t, model(name)])
  }
  return switches
}
let now = NOW

beforeEach(() => {
  io.reset()
  h.restarts = 0
  h.pane = () => pane()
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
  const record = () => JSON.parse(readFileSync(pathOf('a'), 'utf8')).latestModel

  it('the reset is kept beside the choice, so a dashboard restart does not lose it', async () => {
    h.pane = () => pane(WEEKLY)
    await run(NOW, NOW + 10 * MIN)
    expect(record().fallback).toEqual({ model: SONNET, at: NOW, until: RESET })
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
    const rec = { choice: 'latest:opus' as const, model: 'claude-opus-5', fallback: { model: SONNET, at: NOW, until: RESET } }
    const start = (t: number) => settleLatestModel('latest:opus', rec, { cliVersion: null, now: t, revertAfterMs: WINDOW })
    expect(start(NOW + WINDOW)).toBe(rec)
    expect(start(RESET - 1)).toBe(rec)
    expect(start(RESET).fallback).toBeUndefined()
  })

  it('a record without the reset, or with a damaged one, keeps the window', async () => {
    for (const until of [undefined, 'soon', null]) {
      io.reset()
      seed('a', { model: 'latest:opus', latestModel: { choice: 'latest:opus', model: 'claude-opus-5', fallback: { model: SONNET, at: NOW, until } } })
      expect((await run(NOW + HOUR, NOW + DAY)).map(([t]) => t - NOW), String(until)).toEqual([HOUR + Math.ceil((WINDOW - HOUR) / (10 * MIN)) * 10 * MIN])
    }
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
