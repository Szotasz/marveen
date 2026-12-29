// PLANSWITCHAPPR1229: sub-agents moved to another Claude plan through an approval. claudePlan stays an owner-session field
// (agent-put-fields.ts); an agent can only ask. The schedule_change pattern (schedule-change-approval.ts):
//   1. filePlanSwitch: off unless PLAN_SWITCH_VIA_APPROVAL=on. Validates the list, records each agent's plan as it is now,
//      stores the canonical spec and opens a plan_switch approval bound to its sha256, with the owner's text rendered from
//      it. Nothing is switched here.
//   2. consumePlanSwitch (registerApprovalConsumer): after the decision committed, in ONE transaction it consumes the
//      approval (the stored hash, once), stamps the spec row, re-hashes the stored JSON and re-checks every agent and plan;
//      one that changed since the filing refuses them all. Then each agent goes through rotatePlan, the rotation's own
//      write and restart, which compares the agent's plan once more right before its write.
//   3. sweepPlanSwitchOnStart: an approval decided while the consumer could not run is consumed now; one interrupted by a
//      restart is alerted with what was done, never re-run.
import { randomUUID } from 'node:crypto'
import { getDb, createApproval, consumeApproval, registerApprovalConsumer, createAgentMessage, type Approval } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENT_NAME_RE } from '../config-registry.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { SUBAGENT_MAX_DEFERRALS, paneIdle, windowSpent } from '../claude-plan-subagent-rotation.js'
import { FLEET_RESTART_GAP_MS } from '../claude-plan-fleet-rotation.js'
import type { RotateAnswer, RotateInput } from '../claude-plan-group-executor.js'
import { canonicalJson } from './agent-create-spec.js'
import { openCapRefusal } from './agent-create-approval.js'
import { agentConfigUnreadable, listAgentNames, readAgentClaudePlan } from './agent-config.js'
import { getDesiredAgents } from './agent-desired-state.js'
import { agentRunState, planTokenPreflight } from './agent-process.js'
import { getClaudePlan } from './claude-plans.js'
import { readClaudePlansState } from './claude-plans-state.js'
import { paneIdleSamples } from './claude-plan-subagent-wiring.js'
import { rotationCheckEveryMs } from './claude-rotation-backend.js'
import { withRotationLock } from './claude-rotation-lock.js'
import { rotatePlan } from './routes/claude-plans.js'
import { summaryProblem } from './schedule-change-approval.js'
import { PLAN_SWITCH_CATEGORY, planSwitchHash, renderPlanSwitch, type PlanSwitch, type PlanSwitchSpec } from './plan-switch-spec.js'

export { PLAN_SWITCH_CATEGORY } from './plan-switch-spec.js'
/** The owner decides at his own pace, as schedule_change. */
export const PLAN_SWITCH_TIMEOUT_S = 24 * 3600
/** An approval is carried out within a day of the decision (the start-up sweep's reach). */
export const PLAN_SWITCH_CONSUME_WINDOW_S = 24 * 3600
/** As agent_create: a looping agent must not bury the owner in requests. */
export const PLAN_SWITCH_MAX_OPEN_PER_REQUESTER = 3
export const PLAN_SWITCH_MAX_OPEN = 20
/** More agents would not fit one readable card. */
export const PLAN_SWITCH_MAX_AGENTS = 20

const planSwitchOn = (): boolean => String(getEffectiveSettingValue('PLAN_SWITCH_VIA_APPROVAL') ?? '').trim().toLowerCase() === 'on'

/** What carries an approved switch out: the rotation's own parts. A seam for the tests. */
export const planSwitchDeps = {
  rotate: (input: RotateInput): Promise<RotateAnswer> => rotatePlan(input),
  runState: agentRunState,
  desired: (name: string): boolean => getDesiredAgents().has(name),
  paneIdle: async (name: string): Promise<boolean> => paneIdle(await paneIdleSamples(name)),
  tickMs: rotationCheckEveryMs,
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
}

type Answer = { status: number; body: Record<string, unknown> }
const no = (status: number, error: string): Answer => ({ status, body: { error } })
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const hasExactly = (o: Record<string, unknown>, keys: string): boolean => Object.keys(o).sort().join(',') === keys

/** One asked switch, checked against the server's own data. */
function draftSwitch(item: unknown): PlanSwitch | Answer {
  if (!isObj(item) || !hasExactly(item, 'agent,plan') || typeof item.agent !== 'string' || typeof item.plan !== 'string') {
    return no(400, 'every switch must be exactly {"agent": "<name>", "plan": "<plan id>"}')
  }
  const { agent, plan } = item
  if (agent === MAIN_AGENT_ID) return no(400, "the main agent's own plan is not switched this way")
  if (!AGENT_NAME_RE.test(agent) || !listAgentNames().includes(agent)) return no(404, `Agent not found: ${agent}`)
  const target = getClaudePlan(plan)
  if (!target) return no(400, `Unknown plan id: ${plan}`)
  // rotatePlan's own refusals, told before the owner is asked.
  if (!target.channelsAllowed) return no(400, `Plan ${plan} does not allow channels use (channelsAllowed=false)`)
  if (agentConfigUnreadable(agent)) return no(409, `The config of ${agent} cannot be read, so its current plan is unknown`)
  const from = readAgentClaudePlan(agent)
  if (from === plan) return no(400, `${agent} is on plan ${plan} already`)
  if (target.tokenSecretId) {
    const pre = planTokenPreflight(agent, target.tokenSecretId)
    if (pre.kind === 'refuse') return no(409, `Plan ${plan} cannot be used by ${agent}: ${pre.reason}`)
  }
  return { agent, from, from_label: getClaudePlan(from)?.label ?? null, to: plan, to_label: target.label }
}

/** body: {"switches": [{"agent", "plan"}, ...], "reason": "<one line>"}. 201: filed; 200: the same request is open already. */
export function filePlanSwitch(body: unknown, requestedBy: string, lang: 'hu' | 'en'): Answer {
  if (!planSwitchOn()) return no(403, 'Plan switch by approval is off (PLAN_SWITCH_VIA_APPROVAL).')
  if (!isObj(body) || !hasExactly(body, 'reason,switches') || !Array.isArray(body.switches)) {
    return no(400, 'body must be exactly {"switches": [{"agent": "<name>", "plan": "<plan id>"}, ...], "reason": "<one line>"}')
  }
  if (body.switches.length < 1 || body.switches.length > PLAN_SWITCH_MAX_AGENTS) return no(400, `switches must hold 1 to ${PLAN_SWITCH_MAX_AGENTS} items`)
  const wrong = summaryProblem(body.reason)
  if (wrong) return no(400, wrong.replace(/^summary/, 'reason'))
  const switches: PlanSwitch[] = []
  for (const item of body.switches) {
    const d = draftSwitch(item)
    if ('status' in d) return d
    if (switches.some((s) => s.agent === d.agent)) return no(400, `${d.agent} may stand in a request only once`)
    switches.push(d)
  }
  switches.sort((a, b) => (a.agent < b.agent ? -1 : 1))
  const spec: PlanSwitchSpec = { switches, reason: body.reason as string, requested_by: requestedBy }
  const json = canonicalJson(spec)
  const hash = planSwitchHash(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  // The count and the insert in one synchronous transaction, and the same open request is handed back (agent_create).
  const filed = getDb().transaction((): string | { capped: ReturnType<typeof openCapRefusal> } => {
    const open = getDb().prepare(`
      SELECT id, agent_id, content_hash, timeout_at FROM approvals WHERE category = ? AND status = 'pending' AND (timeout_at IS NULL OR timeout_at > ?)
    `).all(PLAN_SWITCH_CATEGORY, now) as Array<{ id: string; agent_id: string; content_hash: string | null; timeout_at: number | null }>
    const same = open.find((o) => o.content_hash === hash)
    if (same) return same.id
    if (open.length >= PLAN_SWITCH_MAX_OPEN || open.filter((o) => o.agent_id === requestedBy).length >= PLAN_SWITCH_MAX_OPEN_PER_REQUESTER) {
      return { capped: openCapRefusal(PLAN_SWITCH_CATEGORY, open, requestedBy, PLAN_SWITCH_MAX_OPEN_PER_REQUESTER) }
    }
    createApproval({ id, agent_id: requestedBy, category: PLAN_SWITCH_CATEGORY, action_description: renderPlanSwitch(spec, hash, lang), action_payload: null, timeout_at: now + PLAN_SWITCH_TIMEOUT_S, content_hash: hash })
    getDb().prepare(`
      INSERT INTO plan_switch_specs (approval_id, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, json, hash, requestedBy, now)
    return id
  })()
  if (typeof filed !== 'string') return { status: 429, body: filed.capped }
  if (filed === id) logger.info({ approvalId: id, requestedBy, agents: switches.map((s) => s.agent) }, 'plan_switch request filed; waiting for the owner')
  return { status: filed === id ? 201 : 200, body: { ok: true, approvalId: filed, contentHash: hash } }
}

/** The stored outcome (applied, partial, failed, refused:..., interrupted), null while none is recorded. */
export function planSwitchOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM plan_switch_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

function setOutcome(approvalId: string, outcome: string): void {
  getDb().prepare('UPDATE plan_switch_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ?').run(outcome, Math.floor(Date.now() / 1000), approvalId)
}

function tellMain(text: string): void {
  try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'plan_switch message to the main agent failed') }
}

/** The target is still the plan the owner read on the card: an id registered again under another label is not. */
const targetUnchanged = (s: PlanSwitch): boolean => getClaudePlan(s.to)?.label === s.to_label

export type PlanSwitchStep = { go: true; spec: PlanSwitchSpec } | { go: false; reason: string }

/** The transaction: consume, stamp, re-check the stored JSON, every agent and every plan. Exported for the tests. */
export function consumePlanSwitchStep(approvalId: string): PlanSwitchStep {
  const db = getDb()
  return db.transaction((): PlanSwitchStep => {
    const row = db.prepare('SELECT spec_json, content_hash FROM plan_switch_specs WHERE approval_id = ?').get(approvalId) as { spec_json: string; content_hash: string } | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const refuse = (reason: string): PlanSwitchStep => { setOutcome(approvalId, `refused:${reason}`); return { go: false, reason } }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: PLAN_SWITCH_CATEGORY, messageId: approvalId, windowSeconds: PLAN_SWITCH_CONSUME_WINDOW_S, category: PLAN_SWITCH_CATEGORY })
    // Two refusals leave the row alone: already_consumed belongs to the run that consumed it, and a request that is not
    // approved may still be.
    if (!c.ok) return c.reason === 'already_consumed' || c.reason === 'not_approved' ? { go: false, reason: c.reason } : refuse(`consume_${c.reason}`)
    const stamped = db.prepare('UPDATE plan_switch_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), approvalId).changes
    if (stamped !== 1) throw new Error('plan_switch spec already consumed while its approval was not')
    if (planSwitchHash(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    if (!planSwitchOn()) return refuse('switched_off')
    const spec = JSON.parse(row.spec_json) as PlanSwitchSpec
    const agents = listAgentNames()
    for (const s of spec.switches) {
      if (!agents.includes(s.agent)) return refuse(`agent_gone:${s.agent}`)
      if (!targetUnchanged(s)) return refuse(`target_plan_changed:${s.to}`)
      if (agentConfigUnreadable(s.agent) || readAgentClaudePlan(s.agent) !== s.from) return refuse(`agent_plan_changed:${s.agent}`)
    }
    return { go: true, spec }
  })()
}

/** One agent, under the rotation lock. The answer is stored and goes to the main agent. */
async function switchOne(s: PlanSwitch): Promise<string> {
  if (!targetUnchanged(s)) return 'failed: the target plan changed meanwhile'
  // The rule of POST /api/agents/:name/restart (RESTARTSTOPPED1005): an agent on an unreachable host is left alone, one
  // stopped on purpose is not started.
  const state = planSwitchDeps.runState(s.agent)
  if (state === 'unreachable') return 'failed: its host is not reachable, nothing was changed'
  const restart = state === 'running' || planSwitchDeps.desired(s.agent)
  const r = await planSwitchDeps.rotate({ agentId: s.agent, targetPlanId: s.to, continue: false, expectPlanId: s.from, ownerApproved: true, ...(restart ? {} : { restart: false }) })
  if (r.status !== 200) {
    // rotatePlan writes the plan before the restart, so a failed restart leaves the new plan set.
    const written = readAgentClaudePlan(s.agent) === s.to ? ' (its plan IS set to the target; the restart did not go through)' : ''
    return `failed: ${r.status} ${typeof r.payload.error === 'string' ? r.payload.error : 'no reason given'}${written}`
  }
  return restart ? 'switched' : 'switched, not running (in effect from its next start)'
}

/** The sub-agent rotation's busy rule (claude-plan-subagent-rotation.ts): a busy pane defers the switch, at most
 *  SUBAGENT_MAX_DEFERRALS ticks; an agent on a spent plan cannot work anyway, so it is not waited for. */
async function mustWait(s: PlanSwitch, deferrals: number): Promise<boolean> {
  if (deferrals >= SUBAGENT_MAX_DEFERRALS || planSwitchDeps.runState(s.agent) !== 'running') return false
  const w = s.from ? readClaudePlansState().plans[s.from]?.windows : undefined
  if (w && windowSpent({ source: 'observed', fiveHour: w.five_hour, sevenDay: w.seven_day }, Date.now())) return false
  return !(await planSwitchDeps.paneIdle(s.agent))
}

const resultLines = (spec: PlanSwitchSpec, results: Record<string, string>): string =>
  spec.switches.map((s) => `- ${s.agent} -> ${s.to}: ${results[s.agent] ?? 'not switched'}`).join('\n')

/** After the consume: the agents one by one, each result written down as it comes. */
async function runPlanSwitch(approvalId: string, spec: PlanSwitchSpec): Promise<void> {
  const results: Record<string, string> = {}
  const note = (agent: string, result: string): void => {
    results[agent] = result
    getDb().prepare('UPDATE plan_switch_specs SET results_json = ? WHERE approval_id = ?').run(JSON.stringify(results), approvalId)
  }
  let waiting = spec.switches
  for (let deferrals = 0; waiting.length > 0; deferrals++) {
    if (deferrals > 0) await planSwitchDeps.sleep(planSwitchDeps.tickMs())
    const busy: PlanSwitch[] = []
    let switchedBefore = false
    for (const s of waiting) {
      if (switchedBefore) await planSwitchDeps.sleep(FLEET_RESTART_GAP_MS)
      switchedBefore = false
      try {
        if (await mustWait(s, deferrals)) { note(s.agent, 'not switched, it was busy'); busy.push(s); continue }
        note(s.agent, 'started, the end is not known')
        switchedBefore = true
        note(s.agent, await withRotationLock(() => switchOne(s)))
      } catch (err) {
        note(s.agent, `failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    waiting = busy
  }
  const ok = Object.values(results).filter((r) => r.startsWith('switched')).length
  const outcome = ok === spec.switches.length ? 'applied' : ok > 0 ? 'partial' : 'failed'
  setOutcome(approvalId, outcome)
  logger.info({ approvalId, outcome, results }, 'plan_switch carried out from an approved request')
  tellMain(`[plan_switch ${outcome}] A Claude-csomag váltásának jóváhagyott kérése (${approvalId}) lefutott. Ügynökönként:\n${resultLines(spec, results)}`)
}

/** The plan_switch consumer: called by the decision core after an approval of this category committed. The re-check runs
 *  at once (a refusal is in the outcome when this returns); the switches go on in the background. */
export async function consumePlanSwitch(approval: Approval): Promise<void> {
  const step = consumePlanSwitchStep(approval.id)
  if (step.go) return runPlanSwitch(approval.id, step.spec)
  if (step.reason === 'already_consumed') return
  logger.warn({ approvalId: approval.id, reason: step.reason }, 'plan_switch refused at the execution')
  tellMain(`A Claude-csomag váltásának jóváhagyott kérése (${approval.id}) nem futott le: ${step.reason}. Egyik ügynök csomagja sem változott.`)
}

let registered = false
export function registerPlanSwitchConsumer(): void {
  if (registered) return
  registerApprovalConsumer(PLAN_SWITCH_CATEGORY, (a) => {
    // Without an outcome the next start reports the request as interrupted.
    void consumePlanSwitch(a).catch((err) => logger.error({ approvalId: a.id, err: err instanceof Error ? err.message : String(err) }, 'plan_switch stopped on an error'))
  })
  registered = true
}

export async function sweepPlanSwitchOnStart(): Promise<{ consumed: number; interrupted: number }> {
  const db = getDb()
  const pending = db.prepare(`
    SELECT a.* FROM approvals a JOIN plan_switch_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status = 'approved' AND a.consumed_at IS NULL AND s.consumed_at IS NULL AND s.outcome IS NULL
  `).all(PLAN_SWITCH_CATEGORY) as Approval[]
  const interrupted = db.prepare('SELECT approval_id, spec_json, results_json FROM plan_switch_specs WHERE consumed_at IS NOT NULL AND outcome IS NULL')
    .all() as Array<{ approval_id: string; spec_json: string; results_json: string | null }>
  for (const r of interrupted) {
    setOutcome(r.approval_id, 'interrupted')
    const lines = resultLines(JSON.parse(r.spec_json) as PlanSwitchSpec, JSON.parse(r.results_json ?? '{}') as Record<string, string>)
    tellMain(`[plan_switch interrupted] A Claude-csomag váltásának jóváhagyott kérése (${r.approval_id}) menet közben megszakadt (újraindulás). Nem futtatom tovább: ami kimaradt, arra új kérés kell. Ügynökönként:\n${lines}`)
  }
  for (const a of pending) await consumePlanSwitch(a)
  return { consumed: pending.length, interrupted: interrupted.length }
}
