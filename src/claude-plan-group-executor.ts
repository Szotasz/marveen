// QUOTAROTGROUP1223: carries out the group switches that claude-plan-group-rotation.ts decides. Runs inside the backend
// tick, under the rotation lock.
//
// The order: the first member is a probe. When it does not come up on the target, it goes back to its old plan and a
// second one tries the same target, because one agent's own trouble says nothing about the plan. When that fails too, the
// target is left out for an hour and everybody else stays. Otherwise the rest follows one by one with a gap, a busy
// member may wait a few ticks, and the main agent goes last. Two failures in a row end the move at any point, and the
// main agent does not follow them. When no sub-agent is able to go, the main agent goes alone, as it would without a group.
//
// A member that did not come up is remembered for a day and goes last. Otherwise two broken agents would be the two
// probes every time, and would keep a whole group on a spent plan. When only such members are left, a spent plan is
// reason enough for the main agent to go alone: nobody else is able to.
//
// The move is written down before the first plan field changes (GroupMoveRecord), and updated before and after every
// member, so a dashboard restart in the middle continues it instead of leaving half of the group behind.
//
// A person is stronger than the move: the member's plan field is compared right before each write (rotatePlan does the
// comparison itself, with nothing in between), and a member that was set by hand is not touched again.
import { FLEET_RESTART_GAP_MS } from './claude-plan-fleet-rotation.js'
import { planTakenBy } from './claude-plan-group-rotation.js'
import { SUBAGENT_MAX_DEFERRALS } from './claude-plan-subagent-rotation.js'
import { patchGroups, type ClaudePlansState, type GroupMemberState, type GroupMoveRecord } from './web/claude-plans-state.js'
import { MAIN_ROTATION_MIN_GAP_MS, mainRotationTooSoon } from './web/claude-rotation-lock.js'

/** How long a target is left out for groups after the members sent there first did not come up on it. */
export const FAILED_TARGET_MS = 60 * 60_000
/** How long a member that did not come up goes last; longer than the above, so that the next try begins with others. */
export const FAILED_MEMBER_MS = 24 * 60 * 60_000
/** This many members in a row that do not come up end the move. */
const MAX_FAILS = 2

/** A move ends by itself after the ticks a busy member may wait, the main agent's 30-minute limit, and two ticks more. */
export function moveLifetimeMs(tickMs: number): number {
  return (SUBAGENT_MAX_DEFERRALS + 2) * tickMs + MAIN_ROTATION_MIN_GAP_MS
}

export interface RotateInput {
  agentId: string
  targetPlanId: string
  continue: boolean
  /** Refuse (409, code plan_changed) unless this is the agent's plan (null: none) at the moment of the write. */
  expectPlanId?: string | null
  /** Back to the plan the agent came from: allowed even when that plan is no rotation target. */
  restore?: boolean
  /** PLANSWITCHAPPR1229: the owner approved this very switch, so it does not need the automatic rotation switched on. */
  ownerApproved?: true
  /** Write the plan only: a sub-agent stopped on purpose is not started (it uses the plan from its next start). */
  restart?: false
}
export type RotateAnswer = { status: number; payload: Record<string, unknown> }

export interface FailedProbe { agent: string; error: string; restored: 'yes' | 'no' | 'changed' }

/** What the owner is told about a move, once, when it ends (or right before the main agent restarts). */
export interface GroupReport {
  outcome: 'done' | 'probe-failed' | 'stopped' | 'expired'
  from: string
  target: string
  moved: string[]
  /** Still on the old plan although nothing was wrong with them. */
  stayed: string[]
  /** Set to the target, but did not come up on it. */
  failed: string[]
  /** Left the move: the agent and why. */
  dropped: Array<{ agent: string; why: string }>
  /** The main agent restarts right after this report. */
  mainNext: boolean
  /** probe-failed: who tried, why each failed, how its way back went, and until when the target is left out. */
  probes?: FailedProbe[]
  leftOutUntil?: number
  /** stopped: what ended it. */
  why?: string
}

export interface GroupExecDeps {
  mainAgentId: string
  readState(): ClaudePlansState
  writeState(s: ClaudePlansState): void
  now(): number
  sleep(ms: number): Promise<void>
  tickMs(): number
  listAgents(): string[]
  /** A sub-agent's plan field, read now. */
  planOf(name: string): string | null
  configUnreadable(name: string): boolean
  isRunning(name: string): boolean
  paneIdle(name: string): Promise<boolean>
  /** Never throws: a failure is an answer with another status. */
  rotate(input: RotateInput): Promise<RotateAnswer>
  report(r: GroupReport): Promise<void>
  warn(line: string): void
}

const PLAN_CHANGED = 'its plan was changed by hand'
const NOT_RUNNING = 'not running'
const WENT_BACK = 'did not come up on it, back on the old plan'

/** The entries of a "name -> until" list that still hold. */
const stillHeld = (held: Record<string, number> | undefined, now: number): Record<string, number> =>
  Object.fromEntries(Object.entries(held ?? {}).filter(([, until]) => until > now))

export async function startGroupMove(input: { from: string; target: string; agents: string[]; main: boolean; spent: boolean }, deps: GroupExecDeps): Promise<string[]> {
  const startedAt = deps.now()
  const names = [...input.agents, ...(input.main ? [deps.mainAgentId] : [])]
  const move: GroupMoveRecord = {
    from: input.from, target: input.target, startedAt, expiresAt: startedAt + moveLifetimeMs(deps.tickMs()),
    phase: 'probe', deferrals: 0, fails: 0, members: Object.fromEntries(names.map((n) => [n, 'waiting'])),
  }
  const state = deps.readState()
  deps.writeState(patchGroups(state, { moves: [...(state.groups?.moves ?? []), move] }))
  return advance(move, input.spent, deps)
}

export async function continueGroupMove(input: { from: string; target: string; go: boolean; spent: boolean; stop: string }, deps: GroupExecDeps): Promise<string[]> {
  const move = deps.readState().groups?.moves?.find((m) => m.from === input.from && m.target === input.target)
  if (!move) return []
  if (input.stop !== '-') await end(move, 'stopped', deps, { why: input.stop })
  else if (deps.now() > move.expiresAt) await end(move, 'expired', deps)
  else if (input.go) return advance(move, input.spent, deps)
  return []
}

const withState = (move: GroupMoveRecord, s: GroupMemberState): string[] => Object.keys(move.members).filter((n) => move.members[n] === s)
const isSame = (a: GroupMoveRecord, b: GroupMoveRecord): boolean => a.from === b.from && a.target === b.target && a.startedAt === b.startedAt

/** Writes the move back (null removes it) on a fresh read: the rotation itself writes the same file. */
function save(move: GroupMoveRecord, next: GroupMoveRecord | null, deps: GroupExecDeps): void {
  const state = deps.readState()
  const moves = (state.groups?.moves ?? []).flatMap((m) => (isSame(m, move) ? (next ? [next] : []) : [m]))
  deps.writeState(patchGroups(state, { moves }))
}

function makeReport(move: GroupMoveRecord, outcome: GroupReport['outcome'], why: ReadonlyMap<string, string>, more: Partial<GroupReport> = {}): GroupReport {
  return {
    outcome, from: move.from, target: move.target, mainNext: false,
    moved: withState(move, 'moved'), stayed: withState(move, 'waiting'), failed: withState(move, 'failed'),
    dropped: withState(move, 'dropped').map((agent) => ({ agent, why: why.get(agent) ?? 'left the switch earlier' })),
    ...more,
  }
}

/** Closes a move that did not reach its end, and says who went and who stayed. */
async function end(move: GroupMoveRecord, outcome: 'stopped' | 'expired', deps: GroupExecDeps, more: Partial<GroupReport> = {}, why: ReadonlyMap<string, string> = new Map()): Promise<void> {
  save(move, null, deps)
  const report = makeReport(move, outcome, why, more)
  // Stopped before anybody moved: the group is whole, and decides again in the next tick.
  if (outcome === 'stopped' && !report.moved.length && !report.failed.length) deps.warn(`claude-plan-group: ${move.from} -> ${move.target} dropped before anybody moved: ${more.why}`)
  else await deps.report(report)
}

/** Goes as far as this tick allows; returns the agents that were switched. */
async function advance(start: GroupMoveRecord, spent: boolean, deps: GroupExecDeps): Promise<string[]> {
  let move = start
  const { from, target } = start
  const main = deps.mainAgentId
  const why = new Map<string, string>()
  const switched: string[] = []
  const probes: FailedProbe[] = []
  /** Somebody failed who was not known for it: that may be the target's own trouble. */
  let newFailure = false

  const set = (patch: Partial<GroupMoveRecord>): void => {
    move = { ...move, ...patch }
    if (!move.moving) delete move.moving
    save(move, move, deps)
  }
  const mark = (name: string, state: GroupMemberState, reason?: string): void => {
    if (reason) why.set(name, reason)
    set({ members: { ...move.members, [name]: state }, moving: undefined })
  }
  const planNow = (name: string): string | null => (name === main ? deps.readState().activePlanByAgent[main] ?? null : deps.planOf(name))
  /** Its switch was under way when the dashboard stopped: the field is written, the outcome unknown. */
  const cutOff = (name: string): boolean => move.moving === name && planNow(name) === target
  const failedBefore = (name: string): boolean => name in stillHeld(deps.readState().groups?.failedMembers, deps.now())
  const waitingAgents = (): string[] => withState(move, 'waiting').filter((n) => n !== main).sort((a, b) => Number(failedBefore(a)) - Number(failedBefore(b)))
  const mayWait = !spent && move.deferrals < SUBAGENT_MAX_DEFERRALS

  /** What stands between the group and its target right now: looked at before every member. */
  const obstacle = (): { stop?: string; hold?: string } => {
    const taken = planTakenBy(target, new Set(Object.keys(move.members)), deps.readState(), main, deps)
    if (taken) return { stop: `taken:${taken}` }
    const blind = deps.listAgents().filter((n) => n !== main && deps.configUnreadable(n))
    return blind.length ? { hold: blind.join(',') } : {}
  }
  const blocked = async (): Promise<boolean> => {
    const o = obstacle()
    if (o.stop) await end(move, 'stopped', deps, { why: o.stop }, why)
    if (o.hold) deps.warn(`claude-plan-group: ${from} -> ${target} waits, unreadable agent config: ${o.hold}`)
    return !!(o.stop ?? o.hold)
  }

  /** Who goes last in the next group switch: a failure adds the member, a success takes it out. */
  const noteMember = (name: string, cameUp: boolean): void => {
    if (name === main) return
    const s = deps.readState()
    const { [name]: _own, ...others } = stillHeld(s.groups?.failedMembers, deps.now())
    deps.writeState(patchGroups(s, { failedMembers: cameUp ? others : { ...others, [name]: deps.now() + FAILED_MEMBER_MS } }))
  }
  /** Switches one member and writes down what happened; the error text only when it did not come up on the target. */
  const switchOne = async (name: string): Promise<{ state: GroupMemberState; error: string }> => {
    const expectPlanId = cutOff(name) ? target : from
    if (planNow(name) !== expectPlanId) { mark(name, 'dropped', PLAN_CHANGED); return { state: 'dropped', error: PLAN_CHANGED } }
    set({ moving: name })
    const r = await deps.rotate({ agentId: name, targetPlanId: target, continue: false, expectPlanId })
    const now = planNow(name)
    const error = typeof r.payload.error === 'string' ? r.payload.error : `HTTP ${r.status}`
    if (now === target) {
      // A failed probe may be followed by another target in the next tick, so only a real switch starts the limit.
      const state: GroupMemberState = r.status === 200 ? 'moved' : 'failed'
      if (state === 'moved') {
        switched.push(name)
        const s = deps.readState()
        const at = deps.now()
        const recent = Object.entries(s.groups?.movedAt ?? {}).filter(([, t]) => mainRotationTooSoon(t, at) !== null)
        deps.writeState(patchGroups(s, { movedAt: { ...Object.fromEntries(recent), [name]: at } }))
      }
      if (state === 'failed' && !failedBefore(name)) newFailure = true
      noteMember(name, state === 'moved')
      // A failed probe stays the one being moved until it is back on its old plan.
      const goesBack = state === 'failed' && move.phase === 'probe'
      set({ members: { ...move.members, [name]: state }, fails: state === 'moved' ? 0 : move.fails + 1, moving: goesBack ? name : undefined })
      return { state, error }
    }
    mark(name, 'dropped', now === from ? error : PLAN_CHANGED)
    return { state: 'dropped', error }
  }
  const leaveOutTarget = (): number => {
    const s = deps.readState()
    const until = deps.now() + FAILED_TARGET_MS
    deps.writeState(patchGroups(s, { failedTargets: { ...stillHeld(s.groups?.failedTargets, deps.now()), [target]: until } }))
    return until
  }
  const dropStopped = (): void => {
    for (const n of waitingAgents()) if (!cutOff(n) && !deps.isRunning(n)) mark(n, 'dropped', NOT_RUNNING)
  }

  const putBack = async (name: string, error: string): Promise<void> => {
    const restored = await restore(name, move, deps)
    mark(name, restored === 'no' ? 'failed' : 'dropped', restored === 'changed' ? PLAN_CHANGED : WENT_BACK)
    probes.push({ agent: name, error, restored })
  }

  dropStopped()
  if (move.phase === 'probe') {
    // The dashboard stopped after the probe had failed and before it was put back.
    if (move.moving && move.members[move.moving] === 'failed') { newFailure = true; await putBack(move.moving, 'interrupted') }
    // The member whose switch was cut off decides first; then one not known to fail, an idle one when there is any.
    const idle = new Map(await Promise.all(waitingAgents().map(async (n) => [n, cutOff(n) || spent || await deps.paneIdle(n)] as const)))
    const queue = waitingAgents().sort((a, b) => Number(cutOff(b)) - Number(cutOff(a)) || Number(failedBefore(a)) - Number(failedBefore(b)) || Number(idle.get(b)) - Number(idle.get(a)))
    for (const name of queue) {
      if (move.fails >= MAX_FAILS) break
      // The second one is looked at again: the first one's two restarts took minutes.
      if (mayWait && !(probes.length ? cutOff(name) || await deps.paneIdle(name) : idle.get(name))) { set({ deferrals: move.deferrals + 1 }); return switched }
      if (probes.length) await deps.sleep(FLEET_RESTART_GAP_MS)
      if (await blocked()) return switched
      const r = await switchOne(name)
      if (r.state === 'moved') { set({ phase: 'bulk' }); break }
      if (r.state === 'failed') await putBack(name, r.error)
    }
    // No sub-agent is on the target. The main agent goes alone when none of them can, but not after two failures, unless
    // both were known to fail and the plan is spent.
    const mainAlone = move.members[main] === 'waiting' && (move.fails < MAX_FAILS || (spent && probes.length >= MAX_FAILS && !newFailure))
    if (move.phase === 'probe' && !mainAlone) {
      // When the refusals were not made by hand, the same target would be tried again in every tick.
      const leftOutUntil = move.fails || [...why.values()].some((w) => w !== PLAN_CHANGED && w !== NOT_RUNNING) ? leaveOutTarget() : undefined
      save(move, null, deps)
      await deps.report(probes.length ? makeReport(move, 'probe-failed', why, { probes, leftOutUntil }) : makeReport(move, 'stopped', why, { why: 'nobody-could-switch' }))
      return switched
    }
  }

  let left = false
  for (const name of move.phase === 'bulk' ? waitingAgents() : []) {
    if (switched.length) await deps.sleep(FLEET_RESTART_GAP_MS)
    // Looked at again here, not at the start of the tick: the restarts before this one took minutes.
    if (!cutOff(name)) {
      if (!deps.isRunning(name)) { mark(name, 'dropped', NOT_RUNNING); continue }
      if (mayWait && !(await deps.paneIdle(name))) { left = true; continue }
    }
    if (await blocked()) return switched
    await switchOne(name)
    if (move.fails >= MAX_FAILS) { await end(move, 'stopped', deps, { why: 'two-failures' }, why); return switched }
  }
  if (left) { set({ deferrals: move.deferrals + 1 }); return switched }

  if (move.members[main] === 'waiting') {
    const lastRotationAt = deps.readState().backend?.lastRotationAt
    if (cutOff(main) && (lastRotationAt ?? 0) >= move.startedAt) mark(main, 'moved')
    else if (planNow(main) !== from && !cutOff(main)) mark(main, 'dropped', PLAN_CHANGED)
    else {
      if (mainRotationTooSoon(lastRotationAt, deps.now()) !== null) return switched
      if (switched.length || probes.length) await deps.sleep(FLEET_RESTART_GAP_MS)
      if (await blocked()) return switched
      // The report goes out first: the main agent's restart may take the channel with it.
      await deps.report(makeReport({ ...move, members: { ...move.members, [main]: 'moved' } }, 'done', why, { mainNext: true }))
      const r = await switchOne(main)
      save(move, null, deps)
      if (r.state !== 'moved') await deps.report(makeReport(move, 'stopped', why, { why: `main:${r.error}` }))
      return switched
    }
  }
  save(move, null, deps)
  await deps.report(makeReport(move, 'done', why))
  return switched
}

/** The failed probe goes back to the old plan, unless somebody set it by hand meanwhile. */
async function restore(name: string, move: GroupMoveRecord, deps: GroupExecDeps): Promise<'yes' | 'no' | 'changed'> {
  const r = await deps.rotate({ agentId: name, targetPlanId: move.from, continue: false, expectPlanId: move.target, restore: true })
  if (r.status === 200) return 'yes'
  return r.payload.code === 'plan_changed' ? 'changed' : 'no'
}
