// ISSUE3746QUOTABLIND1222 (marveen#3746): two registered plans that only sub-agents use. The main agent has no recorded plan
// and spends the fleet setup-token, so the header reading asks with that token, read from its file. Whenever the entry
// cannot be sure of that, it keeps the skip of QUOTAHDRROT1118: a trusted reading of another account is worse than none.
// The state file, the token file and the main agent's config are real files in a temp root; settings, the plan registry
// and the network call are mocked.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClaudePlan } from '../web/claude-plans.js'

const h = vi.hoisted(() => ({ root: '' }))
h.root = mkdtempSync(join(tmpdir(), 'ratelimit-unrecorded-'))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'marveen', PROJECT_ROOT: h.root, STORE_DIR: join(h.root, 'store'),
}))
const settings = new Map<string, string>()
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (k: string) => settings.get(k) ?? (k === 'MAIN_AGENT_CONFIG_DIR' ? '' : '0'),
}))
vi.mock('../web/claude-plans.js', () => ({
  readClaudePlans: () => ['a', 'b'].map((id) => ({ id, label: id, tokenSecretId: `S-${id}`, channelsAllowed: true }) as unknown as ClaudePlan),
}))
const NOW = Date.UTC(2026, 11, 22, 11, 0, 0)
const resetsAt = NOW / 1000 + 3600
const okProbe = {
  ok: true, httpStatus: 200,
  usage: { fiveHour: { usedPercent: 35, resetsAt, status: 'allowed' }, sevenDay: null, overallStatus: 'allowed', representativeClaim: null },
}
let answer: unknown = okProbe
const asked: string[] = []
vi.mock('../claude-plan-usage-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../claude-plan-usage-probe.js')>()),
  probePlanUsage: async (token: string) => { asked.push(token); return answer },
}))

const { readRateLimits, ROTATION_SKIP_REASON, FLEET_TOKEN_REFUSED_REASON } = await import('../claude-ratelimit-reading.js')

const FLEET = 'fake-fleet-token'
const store = join(h.root, 'store')
const setState = (text: string): void => writeFileSync(join(store, 'claude-plans-state.json'), text)
const setToken = (text: string): void => writeFileSync(join(store, '.claude-oauth-token'), text)
const reading = { ok: true, windows: { five_hour: { used_percent: 35, resets_at: resetsAt, status: 'allowed' } } }
const skipped = { ok: false, reason: ROTATION_SKIP_REASON }
const read = () => readRateLimits('host-login-token', () => NOW)

beforeEach(() => {
  rmSync(store, { recursive: true, force: true })
  rmSync(join(h.root, 'agents'), { recursive: true, force: true })
  mkdirSync(store, { recursive: true })
  mkdirSync(join(h.root, 'agents', 'marveen'), { recursive: true })
  settings.clear()
  settings.set('MAIN_AGENT_ISOLATED_CONFIG', '1')
  setToken(FLEET + '\n')
  asked.length = 0
  answer = okProbe
})
afterAll(() => rmSync(h.root, { recursive: true, force: true }))

describe('the header reading with no plan recorded for the main agent (marveen#3746)', () => {
  it.each([
    ['no state file', null],
    ['nothing recorded', '{"activePlanByAgent":{},"plans":{}}'],
    ['only a sub-agent is on a plan', '{"activePlanByAgent":{"zara":"a"},"plans":{}}'],
    ['a fleet record that names no plan', '{"activePlanByAgent":{},"plans":{},"fleet":{"fleetPlanId":null}}'],
  ])('%s: one call, with the fleet setup-token and not with the token it was handed', async (_name, state) => {
    if (state !== null) setState(state)
    expect(await read()).toEqual(reading)
    expect(asked).toEqual([FLEET])
  })

  it.each([
    ['the main agent is on a recorded plan', '{"activePlanByAgent":{"marveen":"a"},"plans":{}}'],
    ['its recorded plan is no longer registered (a running agent may still be on it)', '{"activePlanByAgent":{"marveen":"gone"},"plans":{}}'],
    ['a recorded value that is not a plan id', '{"activePlanByAgent":{"marveen":7},"plans":{}}'],
    ['a fleet plan is recorded (a running agent keeps its old token)', '{"activePlanByAgent":{},"plans":{},"fleet":{"fleetPlanId":"b"}}'],
    ['a fleet record of an unknown shape', '{"activePlanByAgent":{},"plans":{},"fleet":"b"}'],
    ['a state file cut in half', '{"activePlanByAgent":{"mar'],
    ['an empty state file', ''],
    ['a state file that is not an object', '[]'],
    ['a plan map that is not an object', '{"activePlanByAgent":["marveen"],"plans":{}}'],
  ])('%s: no call, the same skip as before', async (_name, state) => {
    setState(state)
    expect(await read()).toEqual(skipped)
    expect(asked).toEqual([])
  })

  it('a state file that cannot be read (a folder in its place): no call', async () => {
    mkdirSync(join(store, 'claude-plans-state.json'))
    expect(await read()).toEqual(skipped)
    expect(asked).toEqual([])
  })

  it.each([['missing', null], ['empty', ' \n']])('the fleet token file is %s: no call', async (_name, text) => {
    if (text === null) rmSync(join(store, '.claude-oauth-token')); else setToken(text)
    expect(await read()).toEqual(skipped)
    expect(asked).toEqual([])
  })

  it('the main agent runs on an API key: no call, the fleet token is not its account', async () => {
    writeFileSync(join(h.root, 'agents', 'marveen', 'agent-config.json'), '{"authMode":"api"}')
    expect(await read()).toEqual(skipped)
    expect(asked).toEqual([])
  })

  it('off rotation the handed token is asked, as before', async () => {
    settings.set('MAIN_AGENT_ISOLATED_CONFIG', '0')
    expect(await read()).toEqual(reading)
    expect(asked).toEqual(['host-login-token'])
  })

  it('a refused fleet token (401): one call and a fixed reason, which does not send usage-collect.py to its next token', async () => {
    answer = { ok: false, error: 'invalid_token', message: 'Token rejected (401)', httpStatus: 401 }
    const out = await read()
    expect(out).toEqual({ ok: false, reason: FLEET_TOKEN_REFUSED_REASON })
    expect(JSON.stringify(out)).not.toContain('(HTTP 401)')
    expect(asked).toEqual([FLEET])
  })

  it.each([
    ['a reading', okProbe],
    ['a refusal', { ok: false, error: 'invalid_token', message: 'Token rejected (401)', httpStatus: 401 }],
    ['another failure', { ok: false, error: 'network', message: 'network' }],
  ])('the fleet token is in no output: %s', async (_name, a) => {
    answer = a
    const written: string[] = []
    const spies = (['stdout', 'stderr'] as const).map((s) =>
      vi.spyOn(process[s], 'write').mockImplementation(((x: string | Uint8Array) => { written.push(String(x)); return true }) as typeof process.stdout.write))
    const logs = (['log', 'error', 'warn'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...x) => { written.push(x.join(' ')) }))
    let out: unknown
    try { out = await read() } finally { for (const s of [...spies, ...logs]) s.mockRestore() }
    expect(asked).toEqual([FLEET])
    expect(JSON.stringify(out) + written.join('') + process.argv.join(' ')).not.toContain(FLEET)
  })
})
