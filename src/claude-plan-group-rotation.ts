// QUOTAROTGROUP1223: agents that share one token plan switch together.
//
// Why: a sub-agent never switches to a plan another agent is on (claude-plan-subagent-rotation.ts), so that it does not
// spend that agent's quota. With the main agent and 14 sub-agents on ONE plan, that rule moved the main agent and two
// sub-agents, and left twelve on the exhausting plan with "nowhere to switch".
//
// The rule here: two or more agents on the same token plan are a group. A group is measured once, decides once and gets
// one target, and the target is a plan nobody outside the group is on. An agent alone on its plan keeps the old rule.
//
// This module only decides, like the rest of the check: it prints lines and never writes the record of a move, because
// the check also runs as a separate process that executes nothing. The executor is claude-plan-group-executor.ts.
//
//   GROUP_ROTATE          start a move: from, target, members, main (yes when the main agent is in the group)
//   GROUP_CONTINUE        an open move: go=no holds it this tick, stop=<reason> ends it
//   GROUP_NO_ALTERNATIVE  the group stays, with what stands in the way (a target that failed, an unreadable config)
import { decideAndRecord, type ActiveReading } from './claude-plan-rotate-heartbeat.js'
import {
  candidateFromObservation, candidateHeadroom, decideRotationAction, effectiveUsedPct, hasSufficientHeadroom,
  ROTATION_GATE, type RotationCandidate,
} from './claude-plan-rotation.js'
import { selectPlansToProbe } from './claude-plan-usage-probe.js'
import type { ClaudePlan } from './web/claude-plans.js'
import { patchGroups, type ClaudePlansState } from './web/claude-plans-state.js'
import { mainRotationTooSoon } from './web/claude-rotation-lock.js'

export interface AgentGroup {
  plan: ClaudePlan
  /** The sub-agents, in name order. */
  agents: string[]
  /** The main agent is in the group. */
  main: boolean
}

/** Two or more agents on the same token plan. `mainPlanId` is the plan the main agent really runs on, else null. */
export function sharedPlanGroups(managed: ReadonlyArray<{ name: string; plan: ClaudePlan }>, mainPlanId: string | null): AgentGroup[] {
  const byPlan = new Map<string, AgentGroup>()
  for (const { name, plan } of managed) {
    const g = byPlan.get(plan.id) ?? { plan, agents: [], main: plan.id === mainPlanId }
    g.agents.push(name)
    byPlan.set(plan.id, g)
  }
  return [...byPlan.values()].filter((g) => g.agents.length + (g.main ? 1 : 0) >= 2)
}

export interface PlanOwnerDeps {
  listAgents(): string[]
  planOf(name: string): string | null
}

/**
 * Who, outside `own`, holds `planId`: an agent (running or not) whose plan field names it, the main agent, or the shared
 * fleet token. Null when it is free for `own`. The target of another open move is reserved by the stage itself.
 */
export function planTakenBy(planId: string, own: ReadonlySet<string>, state: ClaudePlansState, mainAgentId: string, deps: PlanOwnerDeps): string | null {
  if (!own.has(mainAgentId) && state.activePlanByAgent[mainAgentId] === planId) return mainAgentId
  for (const name of deps.listAgents()) {
    if (name !== mainAgentId && !own.has(name) && deps.planOf(name) === planId) return name
  }
  return state.fleet?.fleetPlanId === planId ? 'fleet-token' : null
}

/** Is a switch due on this reading? The same thresholds and near-reset rule as everywhere else. */
function switchDue(planId: string, reading: ActiveReading, nowMs: number): boolean {
  return decideRotationAction({ activePlanId: planId, activeFiveHour: reading.fiveHour, activeSevenDay: reading.sevenDay, candidates: [], nowMs }).action === 'no-alternative'
}

function isSpent(reading: ActiveReading | null, nowMs: number): boolean {
  return !!reading && Math.max(effectiveUsedPct(reading.fiveHour, nowMs), effectiveUsedPct(reading.sevenDay, nowMs)) >= 100
}

/** Below the switch threshold on both windows: a landing place only for a group whose own plan is already spent. */
function belowSwitch(c: RotationCandidate): boolean {
  return 100 - c.freeFivePct < ROTATION_GATE.switchAtPercent && 100 - (c.freeSevenDayPct ?? 100) < ROTATION_GATE.switchAtSevenDayPercent
}

/**
 * The group's target: the most free quota wins (many agents would soon use up the plan that merely resets first), ties
 * by plan id. A candidate near its own limit is taken only when the group's plan is spent and no better one is left.
 */
export function pickGroupTarget(candidates: RotationCandidate[], spent: boolean): string | null {
  const roomy = candidates.filter(hasSufficientHeadroom)
  const pool = roomy.length || !spent ? roomy : candidates.filter(belowSwitch)
  return [...pool].sort((a, b) => candidateHeadroom(b) - candidateHeadroom(a) || (a.planId < b.planId ? -1 : 1))[0]?.planId ?? null
}

export interface GroupStageDeps extends PlanOwnerDeps {
  /** The agent's config exists but cannot be read, so planOf() may hide the plan it is on. */
  configUnreadable(name: string): boolean
  /** One live probe of the plan, recorded in the returned state. */
  measure(plan: ClaudePlan, state: ClaudePlansState): Promise<{ reading: ActiveReading | null; state: ClaudePlansState }>
  /** The plan's last reading is fresh and calm enough to skip the probe. */
  calm(planId: string, state: ClaudePlansState): boolean
  warn(line: string): void
}

export interface GroupStageResult {
  lines: string[]
  state: ClaudePlansState
  /** Agents the group stage answers for in this tick; nobody else decides about them. */
  handled: Set<string>
  /** Plans given to a group in this tick or by an open move. */
  targets: Set<string>
}

const list = (xs: string[]): string => (xs.length ? xs.join(',') : '-')
const yes = (b: boolean): string => (b ? 'yes' : 'no')
/** A directory name goes into a line: whatever is no plain name character is masked. */
const lineName = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 50)

export async function runGroupStage(input: {
  plans: ClaudePlan[]
  state: ClaudePlansState
  managed: ReadonlyArray<{ name: string; plan: ClaudePlan }>
  mainAgentId: string
  mainPlanId: string | null
  nowMs: number
  deps: GroupStageDeps
}): Promise<GroupStageResult> {
  const { plans, mainAgentId, nowMs, deps } = input
  const out: GroupStageResult = { lines: [], state: input.state, handled: new Set(), targets: new Set() }

  for (const move of input.state.groups?.moves ?? []) {
    for (const name of Object.keys(move.members)) out.handled.add(name)
    out.targets.add(move.target)
    const line = (go: boolean, spent: boolean, stop = '-') =>
      out.lines.push(`GROUP_CONTINUE from=${move.from} target=${move.target} go=${yes(go)} spent=${yes(spent)} stop=${stop}`)
    const from = plans.find((p) => p.id === move.from)
    const target = plans.find((p) => p.id === move.target)
    if (!from || !target) { line(false, false, 'plan-gone'); continue }
    try {
      const onTarget = await deps.measure(target, out.state)
      out.state = onTarget.state
      // An unmeasured target is not a reason to stop, and not one to send more agents to it either.
      if (!onTarget.reading) { line(false, false); continue }
      if (switchDue(target.id, onTarget.reading, nowMs)) { line(false, false, 'target-full'); continue }
      const onFrom = await deps.measure(from, out.state)
      out.state = onFrom.state
      line(true, isSpent(onFrom.reading, nowMs))
    } catch (err) {
      // Holds this move only: its members stay handled, the other moves and groups go on.
      line(false, false)
      deps.warn(`claude-plan-rotate-check: group move ${move.from} -> ${move.target} held: ${err instanceof Error ? err.name : 'error'}`)
    }
  }

  const free = input.managed.filter((m) => !out.handled.has(m.name))
  for (const group of sharedPlanGroups(free, out.handled.has(mainAgentId) ? null : input.mainPlanId)) {
    const own = new Set([...group.agents, ...(group.main ? [mainAgentId] : [])])
    for (const name of own) out.handled.add(name)
    try {
      await decideGroup(group, own)
    } catch (err) {
      deps.warn(`claude-plan-rotate-check: group on plan=${group.plan.id} skipped: ${err instanceof Error ? err.name : 'error'}`)
    }
  }
  return out

  async function decideGroup(group: AgentGroup, own: ReadonlySet<string>): Promise<void> {
    const planId = group.plan.id
    const forgetNotices = (): void => {
      const { [planId]: told, ...rest } = out.state.groups?.notices ?? {}
      if (told) out.state = patchGroups(out.state, { notices: rest })
    }
    if (!group.main && deps.calm(planId, out.state)) { forgetNotices(); return }
    const measured = await deps.measure(group.plan, out.state)
    out.state = measured.state
    const reading = measured.reading
    if (!reading) return

    // The shared decision, with every plan reserved: it records the reading and says, in its own words, whether a switch
    // is due. Which plan to take is the group's own question, below.
    const decided = decideAndRecord({
      agentId: group.agents[0],
      plans,
      state: { ...out.state, activePlanByAgent: { ...out.state.activePlanByAgent, ...Object.fromEntries([...own].map((n) => [n, planId])) } },
      activeReading: reading,
      nowMs,
      reservedPlanIds: new Set(plans.map((p) => p.id)),
    })
    if (decided.nextState) out.state = decided.nextState
    if (!decided.printLine) { forgetNotices(); return }
    const figures = decided.printLine.slice(decided.printLine.indexOf('currentLabel='))
    const spent = isSpent(reading, nowMs)

    // The 30-minute limit belongs to the whole group: otherwise a wave of 429s restarts every member again and again.
    const recent = [...own].filter((n) =>
      mainRotationTooSoon(out.state.groups?.movedAt?.[n], nowMs) !== null ||
      (n === mainAgentId && mainRotationTooSoon(out.state.backend?.lastRotationAt, nowMs) !== null))
    if (recent.length) {
      deps.warn(`claude-plan-rotate-check: group on plan=${planId} waits, switched too recently: ${recent.join(',')}`)
      return
    }

    const unreadable = deps.listAgents().filter((n) => n !== mainAgentId && deps.configUnreadable(n))
    const open = plans.filter((p) => p.tokenSecretId && p.channelsAllowed && p.id !== planId && !out.targets.has(p.id) &&
      planTakenBy(p.id, own, out.state, mainAgentId, deps) === null)
    const failedUntil = (id: string): number => out.state.groups?.failedTargets?.[id] ?? 0
    const failed = open.filter((p) => failedUntil(p.id) > nowMs)
    const candidate = (p: ClaudePlan): RotationCandidate | null => candidateFromObservation(p.id, out.state.plans[p.id], nowMs)

    let target: string | null = null
    if (!unreadable.length) {
      // Only a plan measured successfully in this very tick can take a whole group. An idle plan's usage does not move,
      // so one whose last numbers already rule it out is asked again only at the usual idle pace.
      const rest = open.filter((p) => !failed.includes(p))
      const stale = new Set(selectPlansToProbe({ plans, state: out.state, activeAgentId: group.agents[0], nowMs }).map((p) => p.id))
      const looksGood = (p: ClaudePlan): boolean => { const c = candidate(p); return !!c && pickGroupTarget([c], spent) !== null }
      for (const p of rest.filter((q) => stale.has(q.id) || looksGood(q))) out.state = (await deps.measure(p, out.state)).state
      const fresh = rest.filter((p) => { const probe = out.state.plans[p.id]?.lastProbe; return !!probe?.ok && probe.at === nowMs })
      target = pickGroupTarget(fresh.map(candidate).filter((c): c is RotationCandidate => c !== null), spent)
    }

    const members = `members=${group.agents.join(',')} main=${yes(group.main)} spent=${yes(spent)}`
    if (target) {
      out.targets.add(target)
      forgetNotices()
      out.lines.push(`GROUP_ROTATE from=${planId} target=${target} ${members} ${figures}`)
      return
    }
    out.lines.push(`GROUP_NO_ALTERNATIVE from=${planId} ${members} failed=${list(failed.map((p) => `${p.id}:${failedUntil(p.id)}`))} unreadable=${list(unreadable.map(lineName))} ${figures}`)
  }
}
