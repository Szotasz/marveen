// PLANSWITCHAPPR1229: sub-agents moved to another Claude plan through a plan_switch approval, end to end at the server,
// with negative controls: the switch off, refused lists, the shared token (a request only, never a switch), a changed
// spec, a plan or an agent changed since the request, a replay, an expired or rejected request, a generic consume. The DB
// is in memory, the agents and plans are maps, and rotatePlan's own behaviour is pinned in claude-plans-routes.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RotateInput } from '../claude-plan-group-executor.js'

interface Plan { id: string; label: string; channelsAllowed: boolean; tokenSecretId?: string; configDir?: string }
const h = vi.hoisted(() => ({
  settings: {} as Record<string, string>,
  agents: new Map<string, string | null>(),
  unreadable: new Set<string>(),
  plans: new Map<string, unknown>(),
  blocked: new Map<string, string>(),
  secrets: [] as Array<{ id: string; updatedAt: string }>,
  frozen: false,
  told: [] as string[],
  notified: [] as string[],
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: (k: string) => h.settings[k] ?? '' }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => [...h.agents.keys()],
  isKnownAgent: (n: string) => n === 'marveen' || h.agents.has(n),
  readAgentClaudePlan: (n: string) => h.agents.get(n) ?? null,
  agentConfigUnreadable: (n: string) => h.unreadable.has(n),
}))
vi.mock('../web/claude-plans.js', async (orig) => ({ ...(await orig<typeof import('../web/claude-plans.js')>()), getClaudePlan: (id: string | null) => (id === null ? null : h.plans.get(id) ?? null) }))
vi.mock('../web/agent-process.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-process.js')>()), planSwitchBlocker: (n: string) => h.blocked.get(n) ?? null }))
vi.mock('../web/vault.js', async (orig) => ({ ...(await orig<typeof import('../web/vault.js')>()), listSecrets: () => h.secrets }))
vi.mock('../web/fleet-freeze.js', async (orig) => ({ ...(await orig<typeof import('../web/fleet-freeze.js')>()), isFleetFrozen: () => h.frozen }))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-create-gromzo.js')>()), postApprovalToGromzo: async (a: { id: string }) => { h.notified.push(a.id); return 'off' } }))
vi.mock('../db.js', async (orig) => ({ ...(await orig<typeof import('../db.js')>()), createAgentMessage: (_f: string, _t: string, text: string) => { if (!text.startsWith('[APPROVAL_REQUEST]')) h.told.push(text); return 0 as never } }))

const db = await import('../db.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { SETTINGS_REGISTRY } = await import('../config-registry.js')
const { tryHandleApprovals } = await import('../web/routes/approvals.js')
const { registerPlanSwitchConsumer, sweepPlanSwitchOnStart, consumePlanSwitch, planSwitchDeps, planSwitchOutcome, PLAN_SWITCH_MAX_AGENTS, PLAN_SWITCH_MAX_OPEN } = await import('../web/plan-switch-approval.js')
const { SUBAGENT_MAX_DEFERRALS } = await import('../claude-plan-subagent-rotation.js')
registerPlanSwitchConsumer()

const TOKEN_AUTH = { kind: 'token' }
const OWNER_AUTH = { kind: 'session', user: 'owner' }
const PATH = '/api/plan-switch-requests'
const REASON = 'The main plan is near its weekly limit.'

async function call(method: string, path: string, body: unknown, auth: Record<string, unknown> = TOKEN_AUTH, agent = MAIN_AGENT_ID) {
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = { 'x-agent-id': agent }
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await tryHandleApprovals({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
const both = (reason = REASON) => ({ switches: [{ agent: 'worker-b', plan: 'plan-two' }, { agent: 'worker-a', plan: 'plan-two' }], reason })
const file = (body: unknown = both()) => call('POST', PATH, body)
async function filed(body: unknown = both()): Promise<{ id: string; hash: string }> {
  const r = await file(body)
  expect(r.status).toBe(201)
  return { id: r.body.approvalId, hash: r.body.contentHash }
}
const patch = (id: string, body: Record<string, unknown>, auth: Record<string, unknown> = OWNER_AUTH) => call('PATCH', `/api/approvals/${id}`, { resolved_by: 'owner', ...body }, auth)
const approve = (r: { id: string; hash: string }) => patch(r.id, { status: 'approved', content_hash: r.hash })
const row = (id: string) => db.getDb().prepare('SELECT * FROM plan_switch_specs WHERE approval_id = ?').get(id) as Record<string, any>
const settle = () => new Promise((r) => setTimeout(r, 20))

let rotated: RotateInput[] = []
let state: Record<string, 'running' | 'stopped' | 'unreachable'> = {}
let desired: Set<string>
let idle: (name: string) => boolean
let sleeps: number[] = []

beforeEach(() => {
  db.initDatabase(':memory:')
  h.settings = { PLAN_SWITCH_VIA_APPROVAL: 'on' }
  h.agents = new Map([['worker-a', 'plan-one'], ['worker-b', null], ['worker-c', 'plan-gone']])
  h.unreadable = new Set()
  h.plans = new Map<string, Plan>([
    ['plan-one', { id: 'plan-one', label: 'Plan One', channelsAllowed: true, configDir: '/srv/secret-dir' }],
    ['plan-two', { id: 'plan-two', label: 'Plan Two', channelsAllowed: true, tokenSecretId: 'claude-plan-token-plan-two' }],
    ['plan-closed', { id: 'plan-closed', label: 'Closed', channelsAllowed: false }],
  ])
  h.blocked = new Map()
  h.secrets = [{ id: 'claude-plan-token-plan-two', updatedAt: '2026-12-01T00:00:00.000Z' }]
  h.frozen = false
  h.told.length = 0
  h.notified.length = 0
  rotated = []
  sleeps = []
  state = { 'worker-a': 'running', 'worker-b': 'running', 'worker-c': 'running' }
  desired = new Set()
  idle = () => true
  planSwitchDeps.rotate = async (input) => { rotated.push(input); h.agents.set(input.agentId, input.targetPlanId); return { status: 200, payload: { ok: true } } }
  planSwitchDeps.runState = ((n: string) => state[n]) as typeof planSwitchDeps.runState
  planSwitchDeps.desired = (n) => desired.has(n)
  planSwitchDeps.paneIdle = async (n) => idle(n)
  planSwitchDeps.tickMs = () => 600_000
  planSwitchDeps.sleep = async (ms) => { sleeps.push(ms) }
})

describe('POST /api/plan-switch-requests files a request, never a switch', () => {
  it('the switch is off by default, and turning it on needs the owner', () => {
    const def = SETTINGS_REGISTRY.find((d) => d.key === 'PLAN_SWITCH_VIA_APPROVAL')!
    expect(def.default).toBe('off')
    expect([def.loosens!('off', 'on'), def.loosens!('on', 'off')]).toEqual([true, false])
  })

  it('switched off: 403, nothing stored', async () => {
    h.settings = {}
    expect((await file()).status).toBe(403)
    expect(db.listApprovals({ category: 'plan_switch' })).toEqual([])
  })

  it('on, with the shared token: 201, a pending approval bound to the stored spec, the text from the server\'s data, no switch', async () => {
    const r = await file()
    expect([r.status, Object.keys(r.body).sort()]).toEqual([201, ['approvalId', 'contentHash', 'ok']])
    const a = db.getApproval(r.body.approvalId)!
    expect([a.category, a.status, a.content_hash, a.agent_id]).toEqual(['plan_switch', 'pending', r.body.contentHash, MAIN_AGENT_ID])
    expect(a.action_description).toContain('- worker-a: Plan One (plan-one) -> Plan Two (plan-two)')
    expect(a.action_description).toMatch(/- worker-b: \(.+\) -> Plan Two \(plan-two\)/)
    expect(a.action_description).toMatch(/ÚJRAINDÍTJA|RESTARTS/)
    expect(a.action_description).toContain(`"${REASON}"`)
    expect(a.action_description).toContain(a.content_hash!.slice(0, 8))
    const spec = JSON.parse(row(a.id).spec_json)
    expect(spec.switches.map((s: any) => [s.agent, s.from, s.to])).toEqual([['worker-a', 'plan-one', 'plan-two'], ['worker-b', null, 'plan-two']])
    // neither the vault reference nor the config dir of a plan is anywhere
    for (const text of [JSON.stringify(r.body), a.action_description, row(a.id).spec_json]) expect(text).not.toMatch(/claude-plan-token|secret-dir/)
    await settle()
    expect(h.notified).toEqual([a.id])
    expect(rotated).toEqual([])
  })

  it('the reason stays on its own line and cannot look like a server line', async () => {
    const { id } = await filed(both('ok" -> worker-c'))
    expect(db.getApproval(id)!.action_description.split('\n').filter((l) => l.includes('worker-c'))).toEqual([expect.stringContaining('ok\\" -> worker-c')])
    expect((await file(both('one\ntwo'))).status).toBe(400)
  })

  const one = (agent: unknown, plan: unknown, extra = {}) => ({ switches: [{ agent, plan, ...extra }], reason: REASON })
  it.each([
    ['an unknown field', { ...both(), force: true }, 400],
    ['an unknown field in an item', one('worker-a', 'plan-two', { restart: false }), 400],
    ['no reason', { switches: both().switches }, 400],
    ['an empty reason', both(''), 400],
    ['an empty list', { switches: [], reason: REASON }, 400],
    ['too many agents', { switches: Array.from({ length: PLAN_SWITCH_MAX_AGENTS + 1 }, () => ({ agent: 'worker-a', plan: 'plan-two' })), reason: REASON }, 400],
    ['the same agent twice', { switches: [{ agent: 'worker-a', plan: 'plan-two' }, { agent: 'worker-a', plan: 'plan-two' }], reason: REASON }, 400],
    ['the main agent', one(MAIN_AGENT_ID, 'plan-two'), 400],
    ['an unknown agent', one('nobody', 'plan-two'), 404],
    ['a path as the agent', one('../worker-a', 'plan-two'), 404],
    ['an unknown plan', one('worker-a', 'plan-nine'), 400],
    ['a plan closed to channels', one('worker-a', 'plan-closed'), 400],
    ['the plan it is on already', one('worker-a', 'plan-one'), 400],
    ['not an object', [], 400],
    ['not JSON', '{', 400],
  ])('refused, nothing stored: %s', async (_n, body, status) => {
    const r = await file(body)
    expect([r.status, typeof r.body.error]).toEqual([status, 'string'])
    expect(db.listApprovals({ category: 'plan_switch' })).toEqual([])
  })

  it('refused before the owner is asked: an unreadable agent config, a plan token the agent cannot take', async () => {
    h.unreadable.add('worker-a')
    expect((await file()).status).toBe(409)
    h.unreadable.clear()
    h.blocked.set('worker-a', 'plan-token-missing-from-vault')
    expect((await file()).status).toBe(409)
    expect(db.listApprovals({ category: 'plan_switch' })).toEqual([])
  })

  it('a sub-agent\'s own token, an unknown requester and the general filing path are refused', async () => {
    expect((await call('POST', PATH, both(), { kind: 'token', tokenAgent: 'worker-a' })).status).toBe(403)
    expect((await call('POST', PATH, both(), TOKEN_AUTH, 'stranger')).status).toBe(400)
    const r = await call('POST', '/api/approvals', { agent_id: MAIN_AGENT_ID, category: 'plan_switch', action_description: 'x', content_hash: 'a'.repeat(64) })
    expect([r.status, r.body.error]).toEqual([403, expect.stringContaining(PATH)])
    expect(db.listApprovals({ category: 'plan_switch' })).toEqual([])
  })

  it('the same open request comes back with its id; one more than the limit is refused with 429', async () => {
    const first = await filed()
    expect(await file()).toEqual({ status: 200, body: { ok: true, approvalId: first.id, contentHash: first.hash } })
    await filed(both('two')); await filed(both('three'))
    const r = await file(both('four'))
    expect([r.status, r.body.error]).toEqual([429, expect.stringContaining('owner decides one of them')])
    expect(db.listApprovals({ category: 'plan_switch' })).toHaveLength(PLAN_SWITCH_MAX_OPEN)
  })

  it('the limit holds for one shared-token caller under several names', async () => {
    const codes: number[] = []
    for (const who of [MAIN_AGENT_ID, 'worker-a', 'worker-b', 'worker-c']) {
      for (const n of [1, 2, 3]) codes.push((await call('POST', PATH, both(`${who} ${n}`), TOKEN_AUTH, who)).status)
    }
    expect(codes).toEqual([201, 201, 201, ...Array(9).fill(429)])
  })
})

describe('only the owner\'s decision switches anything', () => {
  it('the shared token and a sub-agent token cannot approve, with or without the hash', async () => {
    const r = await filed()
    for (const auth of [TOKEN_AUTH, { kind: 'token', tokenAgent: 'worker-a' }]) {
      expect((await patch(r.id, { status: 'approved', content_hash: r.hash }, auth)).status).toBe(403)
      expect((await patch(r.id, { status: 'approved' }, auth)).status).toBe(403)
    }
    await settle()
    expect([db.getApproval(r.id)!.status, rotated]).toEqual(['pending', []])
  })

  it('the owner without the hash he was shown, or with another: 400 and 409', async () => {
    const r = await filed()
    expect((await patch(r.id, { status: 'approved' })).status).toBe(400)
    expect((await patch(r.id, { status: 'approved', content_hash: 'a'.repeat(64) })).status).toBe(409)
    expect(db.getApproval(r.id)!.status).toBe('pending')
    await settle()
    expect(rotated).toEqual([])
  })

  it('no route changes a filed request: filing again for other agents opens another one', async () => {
    const r = await filed()
    const before = row(r.id)
    await patch(r.id, { status: 'pending', spec: both('changed') }, TOKEN_AUTH)
    const other = await filed(both('other'))
    expect(other.id).not.toBe(r.id)
    expect(row(r.id)).toEqual(before)
  })

  it('approved by the owner: exactly these agents, compared with the recorded plan, restarted with a gap, once', async () => {
    const r = await filed()
    expect((await approve(r)).status).toBe(200)
    await settle()
    expect(rotated).toEqual([
      { agentId: 'worker-a', targetPlanId: 'plan-two', continue: false, expectPlanId: 'plan-one', ownerApproved: true },
      { agentId: 'worker-b', targetPlanId: 'plan-two', continue: false, expectPlanId: null, ownerApproved: true },
    ])
    expect(h.agents.get('worker-c')).toBe('plan-gone')
    expect(sleeps).toEqual([5_000])
    expect(planSwitchOutcome(r.id)).toBe('applied')
    expect(h.told).toHaveLength(1)
    expect(h.told[0]).toContain('- worker-a -> plan-two: switched')
    // replay: the approval route, the consumer itself, the start-up sweep
    expect((await approve(r)).status).toBe(409)
    await consumePlanSwitch(db.getApproval(r.id)!)
    await sweepPlanSwitchOnStart()
    expect([rotated.length, h.told.length, planSwitchOutcome(r.id)]).toEqual([2, 1, 'applied'])
  })

  it('the generic consume cannot spend it', async () => {
    const r = await filed()
    planSwitchDeps.sleep = () => new Promise(() => {})
    await approve(r)
    expect(db.consumeCategoryApproval({ id: r.id, category: 'plan_switch', contentHash: r.hash, consumer: MAIN_AGENT_ID, windowSeconds: 3600 })).toMatchObject({ ok: false })
  })

  it('rejected or expired: nothing happens, also at the next start', async () => {
    const a = await filed()
    expect((await patch(a.id, { status: 'rejected' })).status).toBe(200)
    const b = await filed(both('late'))
    db.getDb().prepare('UPDATE approvals SET timeout_at = 1 WHERE id = ?').run(b.id)
    expect((await approve(b)).status).toBe(409)
    await sweepPlanSwitchOnStart()
    await settle()
    expect(rotated).toEqual([])
  })
})

describe('re-checked at the execution: one change refuses the whole request', () => {
  const cases: Array<[string, () => void, string]> = [
    ['an agent\'s plan was changed', () => { h.agents.set('worker-a', 'plan-closed') }, 'refused:agent_plan_changed:worker-a'],
    ['an agent without a plan got one', () => { h.agents.set('worker-b', 'plan-one') }, 'refused:agent_plan_changed:worker-b'],
    ['an agent\'s config became unreadable', () => { h.unreadable.add('worker-b') }, 'refused:agent_plan_changed:worker-b'],
    ['an agent was deleted', () => { h.agents.delete('worker-b') }, 'refused:agent_gone:worker-b'],
    ['the plan was removed', () => { h.plans.delete('plan-two') }, 'refused:target_plan_changed:plan-two'],
    ['the plan id means another plan now', () => { h.plans.set('plan-two', { id: 'plan-two', label: 'Another', channelsAllowed: true }) }, 'refused:target_plan_changed:plan-two'],
    ['the token of the plan was replaced', () => { h.secrets = [{ id: 'claude-plan-token-plan-two', updatedAt: '2026-12-02T00:00:00.000Z' }] }, 'refused:target_login_changed:plan-two'],
    ['the plan moved from a token to a config dir', () => { h.plans.set('plan-two', { id: 'plan-two', label: 'Plan Two', channelsAllowed: true, configDir: '/srv/other' }) }, 'refused:target_login_changed:plan-two'],
    ['an agent cannot run on the plan any more', () => { h.blocked.set('worker-b', 'x') }, 'refused:agent_cannot_use_plan:worker-b'],
    ['the feature was switched off', () => { h.settings = {} }, 'refused:switched_off'],
    ['the fleet was frozen', () => { h.frozen = true }, 'refused:fleet_frozen'],
  ]
  it.each(cases)('%s', async (_n, change, outcome) => {
    const r = await filed()
    change()
    const res = await approve(r)
    expect([res.status, res.body.outcome]).toEqual([409, outcome])
    await settle()
    expect(rotated).toEqual([])
    expect(h.told).toEqual([expect.stringContaining(outcome.slice('refused:'.length))])
  })

  it('the config dir behind the plan was changed under the same id and label', async () => {
    const r = await filed({ switches: [{ agent: 'worker-b', plan: 'plan-one' }], reason: REASON })
    h.plans.set('plan-one', { id: 'plan-one', label: 'Plan One', channelsAllowed: true, configDir: '/srv/OTHER-account' })
    const res = await approve(r)
    await settle()
    expect([res.status, res.body.outcome, rotated]).toEqual([409, 'refused:target_login_changed:plan-one', []])
    expect(JSON.stringify(res.body)).not.toMatch(/OTHER-account|secret-dir/)
  })

  it('the re-check fails on an error: 500, told once, not carried out at the next start either', async () => {
    const r = await filed()
    const real = h.agents
    h.agents = { keys: () => { throw new Error('read failed') }, has: () => true } as never
    const res = await approve(r)
    h.agents = real
    expect([res.status, res.body.outcome]).toEqual([500, 'error:recheck_failed'])
    expect(h.told).toEqual([expect.stringContaining('új kérés kell')])
    expect(await sweepPlanSwitchOnStart()).toEqual({ consumed: 0, interrupted: 0 })
    await consumePlanSwitch(db.getApproval(r.id)!)
    await settle()
    expect([rotated.length, h.told.length, db.getApproval(r.id)!.consumed_at ?? null]).toEqual([0, 1, null])
  })

  it('a stored spec changed after the filing', async () => {
    const r = await filed()
    db.getDb().prepare("UPDATE plan_switch_specs SET spec_json = replace(spec_json, 'worker-b', 'worker-c') WHERE approval_id = ?").run(r.id)
    expect((await approve(r)).body.outcome).toBe('refused:spec_changed')
    expect(rotated).toEqual([])
  })
})

describe('carrying it out, agent by agent', () => {
  it('a busy agent is waited for on the rotation\'s tick while the others go; idle later, it is switched', async () => {
    let looks = 0
    idle = (n) => n !== 'worker-a' || ++looks > 1
    await approve(await filed())
    await settle()
    expect(rotated.map((r) => r.agentId)).toEqual(['worker-b', 'worker-a'])
    expect(sleeps).toEqual([600_000])
  })

  it('always busy: switched anyway after the rotation\'s number of deferrals', async () => {
    idle = (n) => n !== 'worker-a'
    await approve(await filed())
    await settle()
    expect(sleeps.filter((ms) => ms === 600_000)).toHaveLength(SUBAGENT_MAX_DEFERRALS)
    expect(rotated.map((r) => r.agentId)).toEqual(['worker-b', 'worker-a'])
  })

  it('stopped on purpose: the plan is written, no start; stopped but meant to run: restarted; unreachable host: untouched', async () => {
    state = { 'worker-a': 'stopped', 'worker-b': 'stopped', 'worker-c': 'unreachable' }
    desired = new Set(['worker-b'])
    const r = await filed({ switches: [...both().switches, { agent: 'worker-c', plan: 'plan-two' }], reason: REASON })
    await approve(r)
    await settle()
    expect(rotated.map((x) => [x.agentId, x.restart])).toEqual([['worker-a', false], ['worker-b', undefined]])
    expect(planSwitchOutcome(r.id)).toBe('partial')
    expect(h.told[0]).toMatch(/worker-c -> plan-two: failed: its host is not reachable/)
  })

  it('one fails, the other goes on; the failure says whether the plan was written', async () => {
    planSwitchDeps.rotate = async (input) => {
      rotated.push(input)
      h.agents.set(input.agentId, input.targetPlanId)
      if (input.agentId === 'worker-a') return { status: 500, payload: { error: 'Restart failed' } }
      throw new Error('no such pane')
    }
    const r = await filed()
    await approve(r)
    await settle()
    expect(rotated).toHaveLength(2)
    expect(planSwitchOutcome(r.id)).toBe('failed')
    expect(JSON.parse(row(r.id).results_json)).toEqual({
      'worker-a': 'failed: rotate_restart_failed (its plan IS set to the target; the restart did not go through)',
      'worker-b': 'failed: switch_error',
    })
  })

  it('an error text reaches neither the main agent nor the stored result, only its code does', async () => {
    const RAW = 'ENOENT: /srv/secret-dir/login.json'
    planSwitchDeps.rotate = async (input) => {
      if (input.agentId === 'worker-a') return { status: 418, payload: { error: RAW } }
      throw new Error(RAW)
    }
    const r = await filed()
    await approve(r)
    await settle()
    expect(JSON.parse(row(r.id).results_json)).toEqual({ 'worker-a': 'failed: rotate_failed', 'worker-b': 'failed: switch_error' })
    expect(h.told).toEqual([expect.stringContaining('- worker-b -> plan-two: failed: switch_error')])
    expect(h.told[0] + JSON.stringify(row(r.id))).not.toMatch(/ENOENT|secret-dir/)
  })

  it('restarted, but not seen on the plan token (502): the result does not say that the restart failed', async () => {
    planSwitchDeps.rotate = async (input) => {
      h.agents.set(input.agentId, input.targetPlanId)
      return { status: 502, payload: { error: `Agent ${input.agentId} restarted, but not on the plan token (unknown)` } }
    }
    const r = await filed()
    await approve(r)
    await settle()
    expect(planSwitchOutcome(r.id)).toBe('failed')
    expect(h.told[0]).toContain('its plan IS set to the target; it was restarted, but it is not confirmed that it runs on the plan token')
    expect(h.told[0]).not.toContain('the restart did not go through')
  })

  const meanwhile: Array<[string, () => void, RegExp]> = [
    ['the plan was removed', () => { h.plans.delete('plan-two') }, /worker-a -> plan-two: failed: the target plan changed/],
    ['the plan got another token', () => { h.secrets = [] }, /worker-a -> plan-two: failed: the target plan's login changed/],
    ['the feature was switched off', () => { h.settings = { PLAN_SWITCH_VIA_APPROVAL: 'off' } }, /worker-a -> plan-two: not switched: PLAN_SWITCH_VIA_APPROVAL/],
    ['the fleet was frozen', () => { h.frozen = true }, /worker-a -> plan-two: not switched: the fleet is frozen/],
    ['the agent cannot run on the plan any more', () => { h.blocked.set('worker-a', 'own token file') }, /worker-a -> plan-two: failed: it cannot use the plan, nothing was changed: own token file/],
  ]
  it.each(meanwhile)('while a busy agent was waited for, %s: that agent is not touched', async (_n, change, result) => {
    idle = (n) => n !== 'worker-a'
    planSwitchDeps.sleep = async () => change()
    const r = await filed()
    await approve(r)
    await settle()
    expect(rotated.map((x) => x.agentId)).toEqual(['worker-b'])
    expect(planSwitchOutcome(r.id)).toBe('partial')
    expect(h.told[0]).toMatch(result)
  })
})

describe('the start-up sweep', () => {
  it('approved while the consumer could not run: carried out now', async () => {
    const r = await filed()
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), r.id)
    expect(await sweepPlanSwitchOnStart()).toEqual({ consumed: 1, interrupted: 0 })
    expect([rotated.length, planSwitchOutcome(r.id)]).toEqual([2, 'applied'])
  })

  it('interrupted by a restart: told with what was done, never run again', async () => {
    idle = (n) => n !== 'worker-b'
    planSwitchDeps.sleep = (ms) => (ms === 600_000 ? new Promise(() => {}) : Promise.resolve())
    const r = await filed()
    await approve(r)
    await settle()
    expect(planSwitchOutcome(r.id)).toBeNull()
    expect(await sweepPlanSwitchOnStart()).toEqual({ consumed: 0, interrupted: 1 })
    expect(h.told[0]).toMatch(/worker-a -> plan-two: switched\n- worker-b -> plan-two: not switched, it was busy/)
    expect(await sweepPlanSwitchOnStart()).toEqual({ consumed: 0, interrupted: 0 })
    expect([rotated.length, planSwitchOutcome(r.id)]).toEqual([1, 'interrupted'])
  })
})
