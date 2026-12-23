import { readClaudePlansState } from './claude-plans-state.js'
import { DEFAULT_MAX_AGE_SEC } from './quota.js'
import { currentQuotaSnapshot, planStateSnapshot } from './quota-notice.js'

/** Some sources round the percentage, so a spent week may read a little below 100. */
export const WEEKLY_SPENT_PCT = 99

/**
 * Whether the measured weekly window of a plan (agentPlanKey) is spent now: the model fallback waits for a weekly limit
 * only while it is. False without a reading, with one older than DEFAULT_MAX_AGE_SEC, and once its window has reset. That
 * age, not planStateSnapshot's shorter one: a plan at its limit is probed less often (quota-plan-probe's backoff).
 */
export function weeklyMeasuredSpent(plan: string, nowMs: number): boolean {
  const nowSec = Math.floor(nowMs / 1000)
  const snap = plan ? planStateSnapshot(readClaudePlansState().plans[plan], nowSec, DEFAULT_MAX_AGE_SEC) : currentQuotaSnapshot(nowSec)
  return snap.status === 'ok' && snap.sevenDay !== null && !snap.sevenDay.expired && snap.sevenDay.usedPercentage >= WEEKLY_SPENT_PCT
}
