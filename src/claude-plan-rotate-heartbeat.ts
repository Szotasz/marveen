// Pure core for the plan-rotation heartbeat (PR2c, design 6.3 + 6.6). No fs,
// no child_process, no settings-store -- scripts/claude-plan-rotate-check.ts
// is the thin IO wrapper that collects these inputs and calls decideAndRecord.
// Split into its own src/ module (rather than living directly in the scripts/
// entry point) so it unit-tests under tsc's rootDir=src, the same reason
// quota-gate.ts's decision logic lives under src/ instead of inside a script.
import { parseQuotaSnapshot } from './quota-snapshot.js'
import { oneLineField } from './heartbeat-line.js'
import { decideRotationAction, candidateFromObservation, effectiveUsedPct, IDLE_PROBE_GATE, type RotationCandidate, type ObservedWindow } from './claude-plan-rotation.js'
import { usageFromProbe, PROBE_SOURCE, type ProbeResult } from './claude-plan-usage-probe.js'
import type { ClaudePlan } from './web/claude-plans.js'
import {
  recordObservation,
  markFleetReported,
  type ClaudePlansState,
  type ObservedPlanState,
} from './web/claude-plans-state.js'

export interface RotateCheckResult {
  /** The single structured line to print on stdout, or null to stay silent. */
  printLine: string | null
  /** State to persist. null when nothing changed (e.g. gated off, no plan
   *  assigned yet) -- the caller must not write in that case, to avoid
   *  bumping the file's mtime for no reason. */
  nextState: ClaudePlansState | null
}

const roundMin = (ms: number) => Math.round(ms / 60_000)

/**
 * The ACTIVE plan's current usage, from exactly one source:
 *   - a live probe with that plan's own token (token-mode active plan), or
 *   - usage-collect.py --json (configDir-mode or no recorded active plan).
 * usage-collect reads the HOST session login (~/.claude/.credentials.json,
 * the keychain, or an env_file token), which is a different account from a
 * token-mode plan's. Measured live 2026-09-26: the main agent ran on a token
 * plan at 5h 87% (probe) while usage-collect reported another account at
 * 5h 0% / 7d 100%, and the heartbeat stayed silent. The two sources are
 * therefore never mixed: the caller picks one and passes only its reading.
 *
 * QUOTAMOD5H1223: some plans' answers carry no 5h window at all. Such a reading
 * has only `sevenDay`, and the weekly window decides alone; the missing one is
 * left out, never filled in. A reading always has at least one window.
 */
export interface ActiveReading {
  source: string
  fiveHour?: ObservedWindow
  sevenDay?: ObservedWindow
}

/**
 * The reading from the raw usage-collect.py --json output, or null when the
 * snapshot is not trustworthy enough to act on. Same fail-open rule as
 * quota-gate.ts: an untrusted/missing/incomplete snapshot is not evidence of
 * pressure.
 */
export function activeReadingFromUsageCollect(usageCollectRaw: unknown): ActiveReading | null {
  const snapshot = parseQuotaSnapshot(usageCollectRaw)
  const trustedSources = ['authoritative', 'authoritative_cached']
  if (!snapshot || !trustedSources.includes((snapshot.source ?? '').toLowerCase())) return null
  const win = (w: { used_percent?: unknown; resets_at?: unknown } | undefined): ObservedWindow | undefined =>
    w && typeof w.used_percent === 'number' && typeof w.resets_at === 'number' ? { usedPercent: w.used_percent, resetsAt: w.resets_at } : undefined
  const fiveHour = win(snapshot.windows?.five_hour)
  const sevenDay = win(snapshot.windows?.seven_day)
  if (!fiveHour && !sevenDay) return null
  return { source: snapshot.source ?? 'unknown', ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) }
}

/**
 * The reading from a live probe's parsed usage (usageFromProbe), or null when
 * the probe yielded no window. A per-window "rejected" status is kept, so
 * an exhausted plan reads as 100% (effectiveUsedPct) whatever its percentage.
 */
export function activeReadingFromProbe(
  usage: { fiveHour: { usedPercent: number; resetsAt: number; status: string | null } | null; sevenDay: { usedPercent: number; resetsAt: number; status: string | null } | null } | null,
  source: string,
): ActiveReading | null {
  if (!usage?.fiveHour && !usage?.sevenDay) return null
  const win = (w: { usedPercent: number; resetsAt: number; status: string | null }): ObservedWindow => ({
    usedPercent: w.usedPercent,
    resetsAt: w.resetsAt,
    ...(w.status ? { status: w.status } : {}),
  })
  return {
    source,
    ...(usage.fiveHour ? { fiveHour: win(usage.fiveHour) } : {}),
    ...(usage.sevenDay ? { sevenDay: win(usage.sevenDay) } : {}),
  }
}

/** PLANROTATEDEADLOCK1115 P4: a header-less 429 whose retry-after is longer than this is a spent quota, not a burst. */
export const RATE_LIMIT_EXHAUSTED_RETRY_AFTER_SEC = 300

/** P4: the previous header-less 429 counts toward "twice in a row" only when it is at most this old (Samu, #2821). */
export const HEADERLESS_429_FRESH_MS = 30 * 60_000

/** P4: a retry-after longer than the weekly window parks a plan no further than the weekly window (Dani N2, #2821). */
export const RETRY_AFTER_CAP_SEC = 7 * 24 * 3600

/**
 * PLANROTATEDEADLOCK1115 P4 (Samu 79317): the reading for an active-plan probe that answered 429 without a
 * 5h window. Measured on the chain: such a 429 used to read as "no data"
 * and the decision stayed silent on exactly the exhausted plan.
 * - unified headers present and any window or the overall status "rejected": exhausted;
 * - no unified headers: exhausted when retry-after > 300 s, or when the previous probe of this plan, at most
 *   HEADERLESS_429_FRESH_MS ago, was a header-less 429 too (a burst limit clears within a tick); otherwise null.
 * Exhausted = a 5h window at 100% "rejected" until the weekly reset (when known) or retry-after (else an hour).
 * retry-after is capped at RETRY_AFTER_CAP_SEC.
 */
export function exhaustedReadingFrom429(input: {
  usage: { fiveHour: unknown; sevenDay: { usedPercent: number; resetsAt: number; status: string | null } | null; overallStatus: string | null } | null
  retryAfterSec?: number
  previous?: { at?: number; error?: string; headerless?: boolean }
  nowMs: number
  source: string
}): (ActiveReading & { fiveHour: ObservedWindow }) | null {
  const { usage, previous, nowMs, source } = input
  const retryAfterSec = input.retryAfterSec === undefined ? undefined : Math.min(input.retryAfterSec, RETRY_AFTER_CAP_SEC)
  const nowSec = Math.floor(nowMs / 1000)
  if (usage) {
    const rejected = usage.overallStatus === 'rejected' || usage.sevenDay?.status === 'rejected'
    if (!rejected) return null
    const resetsAt = usage.sevenDay?.status === 'rejected' ? usage.sevenDay.resetsAt : nowSec + (retryAfterSec ?? 3600)
    return {
      source,
      fiveHour: { usedPercent: 100, resetsAt, status: 'rejected' },
      ...(usage.sevenDay ? { sevenDay: { usedPercent: usage.sevenDay.usedPercent, resetsAt: usage.sevenDay.resetsAt, ...(usage.sevenDay.status ? { status: usage.sevenDay.status } : {}) } } : {}),
    }
  }
  const longWait = (retryAfterSec ?? 0) > RATE_LIMIT_EXHAUSTED_RETRY_AFTER_SEC
  const twice = previous?.error === 'rate_limited' && previous.headerless === true
    && typeof previous.at === 'number' && nowMs - previous.at <= HEADERLESS_429_FRESH_MS
  if (!longWait && !twice) return null
  return { source, fiveHour: { usedPercent: 100, resetsAt: nowSec + (longWait ? retryAfterSec! : 3600), status: 'rejected' } }
}

/**
 * The active plan's reading from its own probe, the one path for the main agent and the sub-agents. A 429 without a
 * 5h window goes through exhaustedReadingFrom429 first (its weekly window alone may look calm); what that rule does
 * not call exhausted is left to the weekly window.
 * `previousProbe` is the plan's last probe from BEFORE this one.
 */
export function activeReadingFromResult(
  result: ProbeResult, previousProbe: ObservedPlanState['lastProbe'], nowMs: number,
): ActiveReading | null {
  const usage = usageFromProbe(result)
  const reading = activeReadingFromProbe(usage, PROBE_SOURCE)
  if (reading?.fiveHour || result.ok || result.error !== 'rate_limited') return reading
  return exhaustedReadingFrom429({ usage, retryAfterSec: result.retryAfterSec, previous: previousProbe, nowMs, source: PROBE_SOURCE }) ?? reading
}

/**
 * Is the active plan close enough to a limit that the idle plans are worth a
 * live probe this tick (IDLE_PROBE_GATE, a little below ROTATION_GATE)? False
 * without a reading: not knowing is never a reason to spend another plan's
 * quota. Takes the same reading the decision gets, so the two cannot disagree
 * about which account they are looking at.
 */
export function activeReadingNearLimit(reading: ActiveReading | null, nowMs: number): boolean {
  if (!reading) return false
  if (effectiveUsedPct(reading.fiveHour, nowMs) >= IDLE_PROBE_GATE.fiveHourPercent) return true
  if (!reading.sevenDay) return false
  return effectiveUsedPct(reading.sevenDay, nowMs) >= IDLE_PROBE_GATE.sevenDayPercent
}

/**
 * Everything design 6.3/6.6 decides, given the already-collected inputs:
 * the registered plans, the current state side-car, and the raw
 * usage-collect.py --json output. Preconditions (design 6.2) and the
 * proactive gate (design 6.3) are both applied here; the caller is only
 * responsible for IO (spawning usage-collect.py, reading/writing the state
 * file, printing the result).
 */
export function decideAndRecord(input: {
  agentId: string
  plans: ClaudePlan[]
  state: ClaudePlansState
  /** usage-collect.py --json output. Ignored when `activeReading` is given. */
  usageCollectRaw?: unknown
  /** The active plan's reading from its own probe (token-mode). When this key
   *  is present -- even as null -- usageCollectRaw is not looked at at all. */
  activeReading?: ActiveReading | null
  nowMs: number
  /** SUBPLANTOKEN1110: plan ids a SUB-agent is running on (a token plan in its claudePlan field). Never a
   *  rotation target for `agentId`: rotating onto one would share that sub-agent's quota, and the fleet leg
   *  would make its token the fleet token. Absent = none reserved. */
  reservedPlanIds?: ReadonlySet<string>
}): RotateCheckResult {
  const { agentId, plans, state, usageCollectRaw, nowMs } = input
  const reserved = input.reservedPlanIds ?? new Set<string>()

  // Design 6.2 precondition: rotation only means anything with 2+ registered
  // plans. Below that, strict no-op -- existing single-plan installs must see
  // zero behavior change.
  if (plans.length < 2) return { printLine: null, nextState: null }

  const activePlanId = state.activePlanByAgent[agentId]
  // Bootstrap gap (design 6.5/4 open question, resolved in the PR
  // description): the very first assignment for an agent is not something
  // this heartbeat can guess -- it has no way to know which registered
  // plan's configDir the agent is CURRENTLY running from. That first
  // assignment is a one-time manual POST /api/claude-plans/rotate call;
  // after that, this heartbeat maintains it.
  if (!activePlanId) return { printLine: null, nextState: null }

  const activePlan = plans.find((p) => p.id === activePlanId)
  if (!activePlan) return { printLine: null, nextState: null }

  // Same fail-open rule as quota-gate.ts: an untrusted/missing/incomplete
  // snapshot is not evidence of pressure, so never act on it.
  const readingGiven = 'activeReading' in input
  const active = readingGiven ? input.activeReading ?? null : activeReadingFromUsageCollect(usageCollectRaw)
  if (!active) return { printLine: null, nextState: null }
  const { fiveHour, sevenDay } = active

  const previous = state.plans[activePlanId]
  const observed: ObservedPlanState = {
    // A caller-supplied reading may come from a probe the caller already
    // recorded (token-mode active plan, with its lastProbe outcome); keep that
    // and overallStatus instead of wiping them here.
    ...(readingGiven && previous?.lastProbe ? { lastProbe: previous.lastProbe } : {}),
    ...(readingGiven && previous?.overallStatus ? { overallStatus: previous.overallStatus } : {}),
    observedAt: nowMs,
    source: active.source,
    windows: {
      ...(fiveHour ? { five_hour: fiveHour } : {}),
      ...(sevenDay ? { seven_day: sevenDay } : {}),
    },
  }
  // Telemetry is recorded on every trustworthy tick, independent of whether a
  // rotation decision follows -- the dashboard's "last known %" badge should
  // stay current even on a quiet cycle.
  const stateWithObservation = recordObservation(state, agentId, activePlanId, observed)

  // Candidacy looks at BOTH windows (candidateFromObservation): a plan whose
  // week is spent, or whose token was last rejected as invalid, is not a
  // landing spot however fresh its 5h window looks.
  const candidates: RotationCandidate[] = plans
    .filter((p) => p.id !== activePlanId && p.channelsAllowed && !reserved.has(p.id))
    .map((p) => candidateFromObservation(p.id, stateWithObservation.plans[p.id], nowMs))
    .filter((c): c is RotationCandidate => c !== null)

  const activeSevenDay = observed.windows.seven_day
  const decision = decideRotationAction({
    activePlanId,
    ...(fiveHour ? { activeFiveHour: fiveHour } : {}),
    ...(activeSevenDay ? { activeSevenDay } : {}),
    candidates,
    nowMs,
  })

  // currentPct and resetsInMin are the 5h window's; without one, the weekly's (a measured number, trigger=7d names it).
  const shown = (fiveHour ?? sevenDay)!
  const resetsInMin = roundMin(shown.resetsAt * 1000 - nowMs)
  const pct = Math.round(shown.usedPercent)
  // Appended AFTER the historical fields so a prompt that parses the old
  // ROTATE/NO_ALTERNATIVE shape keeps working; `trigger` names the window
  // that demanded the switch (5h or 7d).
  const weekly = activeSevenDay
    ? ` sevenDayPct=${Math.round(activeSevenDay.usedPercent)} sevenDayResetsInMin=${roundMin(activeSevenDay.resetsAt * 1000 - nowMs)}`
    : ''

  if (decision.action === 'rotate') {
    const target = plans.find((p) => p.id === decision.targetPlanId)
    return {
      printLine: `ROTATE agent=${agentId} target=${decision.targetPlanId} targetLabel=${oneLineField(target?.label ?? decision.targetPlanId)} currentLabel=${oneLineField(activePlan.label)} currentPct=${pct} resetsInMin=${resetsInMin} trigger=${decision.trigger}${weekly}`,
      nextState: stateWithObservation,
    }
  }
  if (decision.action === 'no-alternative') {
    return {
      printLine: `NO_ALTERNATIVE agent=${agentId} currentLabel=${oneLineField(activePlan.label)} currentPct=${pct} resetsInMin=${resetsInMin} trigger=${decision.trigger}${weekly}`,
      nextState: stateWithObservation,
    }
  }
  // no-pressure / near-reset: quiet tick, but the observation is still worth
  // keeping so the dashboard badge does not go stale.
  return { printLine: null, nextState: stateWithObservation }
}

/**
 * The fleet leg of a rotation (CLAUDE_ROTATION_FLEET) runs inside the
 * dashboard after POST /api/claude-plans/rotate has already answered -- and
 * after the main agent that would report it has been restarted. It records
 * its structured line in the state side-car instead; the next heartbeat tick
 * prints it exactly once (this) so the scheduled task can relay it.
 */
export function pendingFleetReport(
  state: ClaudePlansState,
  nowMs: number,
): { printLine: string; nextState: ClaudePlansState } | null {
  if (!state.fleet || state.fleet.reportedAt !== undefined || !state.fleet.line) return null
  return { printLine: state.fleet.line, nextState: markFleetReported(state, nowMs) }
}
