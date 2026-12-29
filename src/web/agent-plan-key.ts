import { MAIN_AGENT_ID } from '../config.js'
import { agentConfigUnreadable, readAgentClaudePlan } from './agent-config.js'
import { usesFleetToken } from './claude-plan-fleet-wiring.js'
import { readClaudePlansState, surelyNoRecordedPlan } from './claude-plans-state.js'

/**
 * The plan an agent runs on, only to tell a switch by (FALLBACKWEEKLY1223): its id, '' when it surely has no recorded
 * one, null when that cannot be told. A sub-agent's own plan field first, then the shared token's plan for an agent on
 * that token; for the main agent its recorded plan.
 */
export function agentPlanKey(name: string): string | null {
  const main = name === MAIN_AGENT_ID
  if (!main) {
    if (agentConfigUnreadable(name)) return null
    const own = readAgentClaudePlan(name)
    if (own) return own
    if (!usesFleetToken(name)) return ''
  }
  const state = readClaudePlansState()
  return (main ? state.activePlanByAgent[name] : state.fleet?.fleetPlanId) || (surelyNoRecordedPlan(name) ? '' : null)
}
