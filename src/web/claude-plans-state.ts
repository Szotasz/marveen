// store/claude-plans-state.json, the machine-managed rotation side-car
// described in
// docs/superpowers/specs/2026-09-11-claude-key-rotation-design.md section 5.2.
//
// PR2b shipped ONLY the reader (behind GET /api/claude-plans/state, for the
// dashboard's plan cards), with a deliberately lenient schema because open
// question #1 (decided 2026-09-12: sub-agents rotate too) had not yet been
// reflected. PR2c finalizes the schema per that decision: `activePlanId` is
// now `activePlanByAgent`, keyed by agent id (MAIN_AGENT_ID for the main
// channels agent, or a sub-agent's name), because rotation runs per agent,
// not once for the fleet. `plans` stays a flat map keyed by plan id -- a
// plan's own usage does not depend on which agent currently points at it.
//
// PR2c also ships the writer: recordObservation() and applyRotation() are
// pure state-transition functions (no fs), unit-tested in isolation, and
// writeClaudePlansState() is the one atomic-write call site. The heartbeat
// entry point (scripts/claude-plan-rotate-check.ts) is the only production
// caller of the writer.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'

export const CLAUDE_PLANS_STATE_PATH = join(PROJECT_ROOT, 'store', 'claude-plans-state.json')

export interface ObservedPlanWindow {
  usedPercent: number
  /** Unix epoch seconds. */
  resetsAt: number
  /** Per-window status as reported by a live probe (e.g. "allowed",
   *  "rejected"). Absent on heartbeat (usage-collect) observations. */
  status?: string
}

/** Outcome of the most recent live probe (src/claude-plan-usage-probe.ts) of
 *  a plan. Kept separately from `observedAt`/`windows` so a FAILED probe
 *  (e.g. a revoked token) is visible without discarding the last good numbers. */
export interface PlanProbeOutcome {
  /** Unix epoch ms. */
  at: number
  ok: boolean
  /** ProbeErrorKind when !ok. */
  error?: string
  httpStatus?: number
  /** PLANROTATEDEADLOCK1115 P4: a 429 with no unified rate-limit headers at all. */
  headerless?: boolean
}

export interface ObservedPlanState {
  /** Unix epoch ms. */
  observedAt: number
  source: string
  windows: Record<string, ObservedPlanWindow>
  /** anthropic-ratelimit-unified-status from a live probe, when known. */
  overallStatus?: string
  /** Unix epoch SECONDS until which a 429 without a 5h window marks the plan exhausted (observationFromProbe). Kept
   *  apart from `windows`, which hold only what the API sent. */
  exhaustedUntil?: number
  lastProbe?: PlanProbeOutcome
}

/** Outcome of the most recent fleet leg of a rotation (CLAUDE_ROTATION_FLEET,
 *  src/claude-plan-fleet-rotation.ts): which plan's token the shared fleet
 *  token file was switched to, and which sub-agents were restarted. */
export interface FleetRotationRecord {
  /** Stored: the plan the shared token file is on, null when not known (see recordFleetRotation). Fresh from
   *  performFleetRotation: the plan the leg was meant to switch to, which `line` names in every case. */
  fleetPlanId: string | null
  /** Unix epoch ms. */
  rotatedAt: number
  /** 'rotated': file written (or already held that token) and restarts ran.
   *  'skipped': nothing touched, see `reason`. 'failed': the file write
   *  itself failed, nothing restarted. */
  outcome: 'rotated' | 'skipped' | 'failed'
  reason?: string
  restarted: string[]
  failed: Array<{ agent: string; error: string }>
  /** Shared-token agents that were not running: they pick the new token up
   *  on their next start, nothing to restart. */
  notRunning: string[]
  /** The structured line (FLEET_ROTATE / FLEET_SKIPPED ...) describing it. */
  line: string
  /** Unix epoch ms at which the heartbeat printed `line`; absent = not yet
   *  reported (scripts/claude-plan-rotate-check.ts prints it once). */
  reportedAt?: number
}

export interface ClaudePlansState {
  /** Which plan id each agent is currently on. A missing key means that agent
   *  has never been rotated (not on the isolated-config path yet, or
   *  rotation has not run for it). */
  activePlanByAgent: Record<string, string>
  plans: Record<string, ObservedPlanState>
  /** Last fleet leg (opt-in). Absent on installs that never ran one. */
  fleet?: FleetRotationRecord
  /** SUBPLANTOKEN1110 2nd PR: per sub-agent rotation bookkeeping (claude-plan-subagent-rotation.ts). Absent = none. */
  subAgents?: Record<string, SubAgentRotationRecord>
  /** PLANROTATEDEADLOCK1115: the dashboard-backend rotation's own bookkeeping. Absent = it never ran. */
  backend?: RotationBackendRecord
  /** QUOTAROTGROUP1223: agents that share one token plan and switch together. Absent = nothing to remember. */
  groups?: GroupRotationState
}

/**
 * `waiting`: still on `from`. `moved`: came up on the target. `failed`: its plan field names the target, but it did not
 * come up on it. `dropped`: it left the move (set by hand meanwhile, refused, not running) and is not taken again.
 */
export type GroupMemberState = 'waiting' | 'moved' | 'failed' | 'dropped'

/**
 * One group switch in progress. It may take several ticks (a busy member waits) and must survive a dashboard restart.
 * Only the executor writes it, under the rotation lock and before the first member's plan field changes; the check,
 * which also runs as a separate process, only reads it.
 */
export interface GroupMoveRecord {
  from: string
  target: string
  /** Unix epoch ms. */
  startedAt: number
  /** Unix epoch ms after which the move is closed, whoever still waits. */
  expiresAt: number
  /** `probe`: nobody is on the target yet, the first member decides. `bulk`: the first one came up on it. */
  phase: 'probe' | 'bulk'
  /** Ticks in which a member was left waiting because its pane was busy. */
  deferrals: number
  members: Record<string, GroupMemberState>
  /** Members in a row that did not come up on the target; one that did sets it back to 0. */
  fails: number
  /** The member being switched right now, or a failed probe on its way back: after a crash its field alone does not say. */
  moving?: string
}

export interface GroupRotationState {
  moves?: GroupMoveRecord[]
  /** Plan id -> Unix epoch ms until which it is no target for a group: the members sent there first did not come up on it. */
  failedTargets?: Record<string, number>
  /** Agent -> Unix epoch ms until which it goes last in a group switch: it did not come up on a new plan. */
  failedMembers?: Record<string, number>
  /** Agent -> Unix epoch ms of its last switch as a group member (the group's minimum gap). */
  movedAt?: Record<string, number>
  /** Plan id -> the reasons already told to the owner while that plan keeps asking for a switch. */
  notices?: Record<string, string[]>
}

export interface RotationBackendRecord {
  /** Unix epoch ms of the last finished check (the liveness alert reads it). */
  lastCheckAt?: number
  /** Owner signals that could not be sent, each with its original [HH:MM]; retried on the next tick, oldest first. */
  pendingSignals?: string[]
  /** How many unsent signals fell off the end of pendingSignals; told to the owner in one line. */
  pendingDropped?: number
  /** NO_ALTERNATIVE signals already sent, one key per agent, plan, trigger and window. */
  noAlternativeSent?: string[]
  /** Unix epoch ms of the last stale-check alert, so one stale episode alerts once. */
  staleAlertAt?: number
  /** Unix epoch ms of the last successful MAIN-agent rotation (tick or route); a second one within
   *  MAIN_ROTATION_MIN_GAP_MS is refused (claude-rotation-lock.ts). */
  lastRotationAt?: number
  /** Unix epoch ms the owner was told that the edited old rotation task was disabled, so a restart does not repeat it. */
  retiredTaskNoticeAt?: number
}

/** A sub-agent's rotation bookkeeping between heartbeat ticks. */
export interface SubAgentRotationRecord {
  /** Ticks a due switch was deferred because the agent's pane was busy (at most SUBAGENT_MAX_DEFERRALS). */
  deferrals: number
  /** The NO_ALTERNATIVE notice already printed for this window (trigger + reset time), so it is sent once. */
  notice?: string
}

const EMPTY_STATE: ClaudePlansState = { activePlanByAgent: {}, plans: {} }

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!isPlainObject(v)) return false
  return Object.values(v).every((x) => typeof x === 'string')
}

function readSubAgents(v: unknown): Record<string, SubAgentRotationRecord> | undefined {
  if (!isPlainObject(v)) return undefined
  const out: Record<string, SubAgentRotationRecord> = {}
  for (const [name, r] of Object.entries(v)) {
    if (!isPlainObject(r)) continue
    const deferrals = typeof r.deferrals === 'number' && Number.isInteger(r.deferrals) && r.deferrals >= 0 ? r.deferrals : 0
    out[name] = { deferrals, ...(typeof r.notice === 'string' ? { notice: r.notice } : {}) }
  }
  return Object.keys(out).length ? out : undefined
}

function readBackend(v: unknown): RotationBackendRecord | undefined {
  if (!isPlainObject(v)) return undefined
  const strings = (x: unknown): string[] | undefined => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : undefined)
  const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined)
  const out: RotationBackendRecord = {}
  const lastCheckAt = num(v.lastCheckAt); if (lastCheckAt !== undefined) out.lastCheckAt = lastCheckAt
  const staleAlertAt = num(v.staleAlertAt); if (staleAlertAt !== undefined) out.staleAlertAt = staleAlertAt
  const lastRotationAt = num(v.lastRotationAt); if (lastRotationAt !== undefined) out.lastRotationAt = lastRotationAt
  const retiredTaskNoticeAt = num(v.retiredTaskNoticeAt); if (retiredTaskNoticeAt !== undefined) out.retiredTaskNoticeAt = retiredTaskNoticeAt
  const pendingSignals = strings(v.pendingSignals); if (pendingSignals?.length) out.pendingSignals = pendingSignals
  const pendingDropped = num(v.pendingDropped); if (pendingDropped !== undefined && pendingDropped > 0) out.pendingDropped = pendingDropped
  const noAlternativeSent = strings(v.noAlternativeSent); if (noAlternativeSent?.length) out.noAlternativeSent = noAlternativeSent
  return Object.keys(out).length ? out : undefined
}

const isTime = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const GROUP_MEMBER_STATES: readonly unknown[] = ['waiting', 'moved', 'failed', 'dropped']

function readGroupMove(v: unknown): GroupMoveRecord | null {
  if (!isPlainObject(v) || !isPlainObject(v.members)) return null
  if (typeof v.from !== 'string' || typeof v.target !== 'string' || !isTime(v.startedAt) || !isTime(v.expiresAt)) return null
  if (v.phase !== 'probe' && v.phase !== 'bulk') return null
  if (!Object.values(v.members).every((m) => GROUP_MEMBER_STATES.includes(m))) return null
  return {
    from: v.from, target: v.target, startedAt: v.startedAt, expiresAt: v.expiresAt, phase: v.phase,
    deferrals: isTime(v.deferrals) ? v.deferrals : 0,
    fails: isTime(v.fails) ? v.fails : 0,
    members: v.members as Record<string, GroupMemberState>,
    ...(typeof v.moving === 'string' ? { moving: v.moving } : {}),
  }
}

function readGroups(v: unknown): GroupRotationState | undefined {
  if (!isPlainObject(v)) return undefined
  const pick = <T>(x: unknown, ok: (y: unknown) => y is T): Record<string, T> =>
    isPlainObject(x) ? Object.fromEntries(Object.entries(x).filter((e): e is [string, T] => ok(e[1]))) : {}
  const isStrings = (y: unknown): y is string[] => Array.isArray(y) && y.every((s) => typeof s === 'string')
  return compactGroups({
    moves: Array.isArray(v.moves) ? v.moves.map(readGroupMove).filter((m): m is GroupMoveRecord => m !== null) : [],
    failedTargets: pick(v.failedTargets, isTime),
    failedMembers: pick(v.failedMembers, isTime),
    movedAt: pick(v.movedAt, isTime),
    notices: pick(v.notices, isStrings),
  })
}

/** Leaves the empty parts out; undefined when nothing is left. */
function compactGroups(g: GroupRotationState): GroupRotationState | undefined {
  const parts = Object.entries(g).filter(([, v]) => v !== undefined && Object.keys(v as object).length > 0)
  return parts.length ? (Object.fromEntries(parts) as GroupRotationState) : undefined
}

// Pure state transition (QUOTAROTGROUP1223): replace the given parts of the group bookkeeping.
export function patchGroups(state: ClaudePlansState, patch: GroupRotationState): ClaudePlansState {
  const { groups, ...rest } = state
  const next = compactGroups({ ...groups, ...patch })
  return next ? { ...rest, groups: next } : rest
}

export function readClaudePlansState(): ClaudePlansState {
  if (!existsSync(CLAUDE_PLANS_STATE_PATH)) return EMPTY_STATE
  try {
    const raw: unknown = JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf8'))
    if (!isPlainObject(raw)) return EMPTY_STATE
    const activePlanByAgent = isStringRecord(raw.activePlanByAgent) ? raw.activePlanByAgent : {}
    const plans = isPlainObject(raw.plans) ? (raw.plans as unknown as ClaudePlansState['plans']) : {}
    const fleet = isPlainObject(raw.fleet) && (typeof raw.fleet.fleetPlanId === 'string' || raw.fleet.fleetPlanId === null)
      ? (raw.fleet as unknown as FleetRotationRecord)
      : undefined
    const subAgents = readSubAgents(raw.subAgents)
    const backend = readBackend(raw.backend)
    const groups = readGroups(raw.groups)
    return {
      activePlanByAgent, plans,
      ...(fleet ? { fleet } : {}),
      ...(subAgents ? { subAgents } : {}),
      ...(backend ? { backend } : {}),
      ...(groups ? { groups } : {}),
    }
  } catch {
    return EMPTY_STATE
  }
}

/**
 * Whether `agentId` surely runs on no recorded plan (ISSUE3746QUOTABLIND1222): there is no side-car, or a readable one
 * without a plan for this agent and without a fleet plan. readClaudePlansState() answers a broken file with an empty
 * state, which would read as "no plan", so this reads the file itself and answers false whenever it cannot tell. A fleet
 * plan counts too: a fleet rotation rewrites the shared token file, and a running agent keeps its old token until its
 * restart. Nothing removes an agent's recorded plan, so a missing key means the agent was never rotated.
 */
export function surelyNoRecordedPlan(agentId: string): boolean {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf8'))
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
  if (!isPlainObject(raw)) return false
  const fleet = raw.fleet ?? {}
  if (!isPlainObject(fleet) || (fleet.fleetPlanId ?? null) !== null) return false
  const active = raw.activePlanByAgent ?? {}
  return isPlainObject(active) && !Object.hasOwn(active, agentId)
}

// Atomic overwrite of the whole side-car. Callers read-modify-write via
// recordObservation()/applyRotation() below, then call this once -- mirrors
// writeClaudePlans()'s single-writer-per-call shape in claude-plans.ts.
export function writeClaudePlansState(state: ClaudePlansState): void {
  mkdirSync(dirname(CLAUDE_PLANS_STATE_PATH), { recursive: true })
  atomicWriteFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify(state, null, 2) + '\n')
}

// Pure state transition: record a freshly observed quota snapshot for
// `planId` (the plan `agentId` is CURRENTLY on) and make sure `agentId` is
// marked as being on that plan. Called every heartbeat tick regardless of
// whether a rotation decision follows, so the dashboard's "last known %"
// badge stays current even when nothing rotates.
export function recordObservation(
  state: ClaudePlansState,
  agentId: string,
  planId: string,
  observed: ObservedPlanState,
): ClaudePlansState {
  const next = recordPlanObservation(state, planId, observed)
  return { ...next, activePlanByAgent: { ...state.activePlanByAgent, [agentId]: planId } }
}

// Pure state transition: record an observation for `planId` WITHOUT touching
// which plan any agent is on. This is the live-probe path (a plan's usage is
// read directly with its own token while it is idle); recordObservation above
// would wrongly mark the probed plan as an agent's active one.
export function recordPlanObservation(
  state: ClaudePlansState,
  planId: string,
  observed: ObservedPlanState,
): ClaudePlansState {
  return { ...state, plans: { ...state.plans, [planId]: observed } }
}

// Pure state transition: point `agentId` at `targetPlanId`. Used both by an
// actual rotation and by the one-time bootstrap assignment (design 6.5/4's
// open bootstrap question, resolved in the PR2c description: the very first
// assignment for an agent is just a rotation with no prior active plan --
// there is no separate bootstrap code path).
export function applyRotation(
  state: ClaudePlansState,
  agentId: string,
  targetPlanId: string,
): ClaudePlansState {
  return { ...state, activePlanByAgent: { ...state.activePlanByAgent, [agentId]: targetPlanId } }
}

// Pure state transition: record the outcome of a fleet leg. Replaces any
// previous record (only the latest one is interesting, and a fresh record
// has no reportedAt, so the heartbeat reports it once). A skipped or failed leg
// left the token file as it was, so the plan it is on stays the earlier one:
// the rotation reads this field to tell which plan is taken (ROTFLEETID1223).
export function recordFleetRotation(state: ClaudePlansState, record: FleetRotationRecord): ClaudePlansState {
  const fleetPlanId = record.outcome === 'rotated' ? record.fleetPlanId : state.fleet?.fleetPlanId ?? null
  return { ...state, fleet: { ...record, fleetPlanId } }
}

// Pure state transition: mark the current fleet record as reported.
export function markFleetReported(state: ClaudePlansState, nowMs: number): ClaudePlansState {
  if (!state.fleet) return state
  return { ...state, fleet: { ...state.fleet, reportedAt: nowMs } }
}

// Pure state transition (SUBPLANTOKEN1110 2nd PR): set a sub-agent's rotation bookkeeping; null clears it.
export function setSubAgentRecord(state: ClaudePlansState, name: string, record: SubAgentRotationRecord | null): ClaudePlansState {
  const subAgents = { ...(state.subAgents ?? {}) }
  if (record && (record.deferrals > 0 || record.notice)) subAgents[name] = record
  else delete subAgents[name]
  const { subAgents: _old, ...rest } = state
  return Object.keys(subAgents).length ? { ...rest, subAgents } : rest
}
