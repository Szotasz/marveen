import { PROBE_SOURCE } from '../claude-plan-usage-probe.js'
import { getClaudePlan } from './claude-plans.js'
import { readClaudePlansState, type ObservedPlanState } from './claude-plans-state.js'
import { DEFAULT_MAX_AGE_SEC } from './quota.js'
import { currentQuotaSnapshot, planStateSnapshot } from './quota-notice.js'
import { listSecrets } from './vault.js'

/** Some sources round the percentage, so a spent week may read a little below 100. */
export const WEEKLY_SPENT_PCT = 99

const WEEK_SEC = 7 * 24 * 3600

/**
 * Whether the measured weekly window of a plan (agentPlanKey) is spent now: the model fallback waits for a weekly limit
 * only while it is. False without a reading, with one older than DEFAULT_MAX_AGE_SEC (but see spentUntilReset), and once
 * its window has reset. That age, not planStateSnapshot's shorter one: a plan at its limit is probed less often
 * (quota-plan-probe's backoff).
 */
export function weeklyMeasuredSpent(plan: string, nowMs: number): boolean {
  const nowSec = Math.floor(nowMs / 1000)
  const observed = plan ? readClaudePlansState().plans[plan] : undefined
  const maxAgeSec = spentUntilReset(plan, observed) ? WEEK_SEC : DEFAULT_MAX_AGE_SEC
  const snap = plan ? planStateSnapshot(observed, nowSec, maxAgeSec) : currentQuotaSnapshot(nowSec)
  return snap.status === 'ok' && snap.sevenDay !== null && !snap.sevenDay.expired && snap.sevenDay.usedPercentage >= WEEKLY_SPENT_PCT
}

/**
 * WEEKLYSPENTAGE1223: a spent week stays spent until its own reset, however old the reading is: nobody measures a plan whose
 * agents are idle. Only when the reading is surely about the plan's token of now: made by the probe, with that token, and
 * after the token was last stored. A login plan's change of account is not recorded anywhere, and neither is the account
 * behind the readings of an agent without a plan, so those keep DEFAULT_MAX_AGE_SEC.
 */
function spentUntilReset(plan: string, observed: ObservedPlanState | undefined): boolean {
  if (observed?.source !== PROBE_SOURCE) return false
  const week = observed.windows?.['seven_day']
  if (!week || !(week.usedPercent >= WEEKLY_SPENT_PCT)) return false
  const aheadSec = week.resetsAt - observed.observedAt / 1000
  if (!(aheadSec > 0 && aheadSec <= WEEK_SEC)) return false
  try {
    const secret = getClaudePlan(plan)?.tokenSecretId
    const stored = secret ? listSecrets().find((s) => s.id === secret)?.updatedAt : undefined
    return stored !== undefined && observed.observedAt > Date.parse(stored)
  } catch {
    return false
  }
}
