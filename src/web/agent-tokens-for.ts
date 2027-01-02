// AGENTTOKENS1104: the checks on a new AGENT_TOKENS_FOR list, one place for the Settings route (the whole list saved) and
// for the owner's Gromzo approval (one agent put on the list or taken off it, setting-change-approval.ts).
import { HEARTBEAT_AGENT_ID, MAIN_AGENT_ID } from '../config.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { listAgentNames, readAgentRemoteHost } from './agent-config.js'
import { fleetAgentTokensEnabled, parseAgentTokensFor } from './agent-tokens.js'

const words = (value: string): string[] => value.split(/[\s,]+/).filter(Boolean)

// Names that can never run on their own token are refused at the save, not at the agent's next start. A name with no
// agent folder is saved (it may be created later) and reported back.
export function checkAgentTokensFor(value: string): { error?: string; unknownAgents: string[] } {
  const written = words(value).map((n) => n.toLowerCase())
  const never = written.filter((n) => n === MAIN_AGENT_ID.toLowerCase() || n === HEARTBEAT_AGENT_ID)
  if (never.length) return { error: `Saját token erre nem állítható be: ${never.join(', ')} (a fő ügynök és a heartbeat a közös tokent használja).`, unknownAgents: [] }
  const byName = new Map(listAgentNames().map((n) => [n.toLowerCase(), n]))
  const remote = written.filter((n) => byName.has(n) && readAgentRemoteHost(byName.get(n)!))
  if (remote.length) return { error: `Távoli gépen futó ügynökre nem állítható saját token: ${remote.join(', ')}.`, unknownAgents: [] }
  const listed = parseAgentTokensFor(value)
  return { unknownAgents: [...new Set(written)].filter((n) => !listed.has(n) || !byName.has(n)) }
}

export type AgentTokenOp = 'add' | 'remove'
const currentList = (): string => String(getEffectiveSettingValue('AGENT_TOKENS_FOR'))

/** Is the agent (lower case) on the list as it is written now. */
export function isOnAgentTokensFor(agent: string): boolean {
  return words(currentList()).some((n) => n.toLowerCase() === agent)
}

/**
 * The list with ONE agent (lower case) put on it or taken off, worked out from the list as it is now; every other name
 * stays as it was written. Putting one on runs the Settings route's check on the whole new list, and here an agent that
 * does not exist is refused too. Taking one off is not checked: a name that should not be there has to come off.
 */
export function planAgentTokensChange(op: AgentTokenOp, agent: string): { ok: true; from: string; to: string } | { ok: false; code: string; message: string } {
  // the owner's text speaks of the shared token, which no sub-agent is on under the fleet-wide switch
  if (fleetAgentTokensEnabled()) return { ok: false, code: 'fleet_tokens_on', message: 'AGENT_TOKENS is on: every sub-agent has its own token already.' }
  const from = currentList()
  if (isOnAgentTokensFor(agent) === (op === 'add')) return { ok: false, code: 'no_change', message: `${agent} is ${op === 'add' ? 'already' : 'not'} on AGENT_TOKENS_FOR.` }
  if (op === 'remove') return { ok: true, from, to: words(from).filter((n) => n.toLowerCase() !== agent).join(', ') }
  const to = [...words(from), agent].join(', ')
  const check = checkAgentTokensFor(to)
  if (check.error) return { ok: false, code: 'agent_refused', message: check.error }
  if (check.unknownAgents.includes(agent)) return { ok: false, code: 'unknown_agent', message: `There is no agent named ${agent}.` }
  return { ok: true, from, to }
}
