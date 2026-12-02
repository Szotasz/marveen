// Watches the agent panes for a per-model limit banner and keeps the live ones
// in store/claude-model-limits.json, so Settings -> Claude plans can show
// "Fable limit reached: revizor, resets 22:00" on the right plan card even
// after the agent moved to another model and the banner left its pane.
//
// Rules (pure, in sweepModelLimits):
// - An entry is keyed by agent + model. Its reset time is read ONCE, at the
//   first sighting, so a bare "10pm" seen at 16:50 means today 22:00 even if
//   the same stale banner is still on screen at 22:30.
// - An entry whose reset time has passed is dropped, and the very same banner
//   line is then ignored for that agent until it leaves the pane (it describes
//   the window that just reset).
// - An entry with an unreadable reset time is kept while its banner is on
//   screen and for UNKNOWN_RESET_KEEP_MS after it was last seen.
// - The plan is the agent's recorded plan (activePlanByAgent, then the fleet
//   plan of the last fleet rotation for a fleet-token agent);
//   null when none of these is known, and the card list then shows the entry
//   above the cards instead of guessing a plan.
import { logger } from '../logger.js'
import { MAIN_AGENT_ID } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { listAgentNames, readAgentRemoteHost } from './agent-config.js'
import { agentRunState, agentSessionName, capturePane } from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { readClaudePlansState, type ClaudePlansState } from './claude-plans-state.js'
import { usesFleetToken } from './claude-plan-fleet-wiring.js'
import { whileNotFrozen } from './fleet-freeze.js'
import { readModelFor } from './model-fallback-runner.js'
import { MODEL_LIMITS_PATH, readModelLimits, type ModelLimitEntry, type ModelLimitsFile } from './model-limit-store.js'
import { findModelLimitBanner, resetsAtFrom, type ModelLimitBanner } from '../model-limit-banner.js'

export { MODEL_LIMITS_PATH, readModelLimits, EMPTY_MODEL_LIMITS, liveModelLimits } from './model-limit-store.js'
export type { ModelLimitEntry, ModelLimitsFile } from './model-limit-store.js'

const INITIAL_DELAY_MS = 40_000
const INTERVAL_MS = 120_000
export const UNKNOWN_RESET_KEEP_MS = 6 * 3_600_000

export function planForAgent(agent: string, state: ClaudePlansState, fleetAgent: boolean): string | null {
  const direct = state.activePlanByAgent?.[agent]
  if (direct) return direct
  if (fleetAgent && state.fleet?.fleetPlanId) return state.fleet.fleetPlanId
  return null
}

export interface PaneReading {
  agent: string
  /** null: the pane could not be read this round (agent down, tmux error). */
  banner: ModelLimitBanner | null | undefined
  planId: string | null
  /** The agent's configured model id ("claude-fable-5-2"), or null when unknown. */
  model?: string | null
}

/**
 * A banner counts for an agent only when it names the model the agent runs.
 * Measured 2026-12-02: the main agent's pane showed Revizor's banner verbatim
 * ("⎿  You've hit your Fable limit · resets 10pm (Europe/Budapest)") inside a
 * tool result, in the same shape as a real one; the main agent was not on
 * Fable. An unknown model accepts the banner.
 */
export function bannerFitsModel(bannerModel: string, agentModel: string | null | undefined): boolean {
  if (!agentModel) return true
  const word = bannerModel.split(' ')[0].toLowerCase()
  return agentModel.toLowerCase().includes(word)
}

/** One sweep, pure. `readings` holds every agent checked this round. */
export function sweepModelLimits(prev: ModelLimitsFile, readings: PaneReading[], nowMs: number, localZone: string): ModelLimitsFile {
  const expiredLines = { ...prev.expiredLines }
  const byKey = new Map(prev.entries.map((e) => [e.agent + '\u0000' + e.model, { ...e }]))
  for (const r of readings) {
    if (r.banner === undefined) continue // not read: keep what we had
    const b = r.banner
    if (!b) {
      delete expiredLines[r.agent] // the stale banner left the pane
      continue
    }
    if (expiredLines[r.agent] === b.line) continue
    // A sub-agent's own notification belongs to this session whatever the parent's model is (Revizor P1);
    // only a bare banner has to name the model the agent runs (the quoted-banner case).
    if (b.source !== 'subagent' && !bannerFitsModel(b.model, r.model)) continue
    const key = r.agent + '\u0000' + b.model
    const cur = byKey.get(key)
    if (cur && cur.line === b.line) {
      cur.lastSeenAt = nowMs
      cur.planId = r.planId ?? cur.planId
    } else {
      byKey.set(key, {
        agent: r.agent, model: b.model, line: b.line, resetsText: b.resetsText,
        resetsAt: resetsAtFrom(b.resetsText, nowMs, localZone),
        firstSeenAt: nowMs, lastSeenAt: nowMs, planId: r.planId,
      })
    }
  }
  const entries: ModelLimitEntry[] = []
  for (const e of byKey.values()) {
    if (e.resetsAt !== null && e.resetsAt <= nowMs) {
      expiredLines[e.agent] = e.line
      continue
    }
    if (e.resetsAt === null && nowMs - e.lastSeenAt > UNKNOWN_RESET_KEEP_MS) continue
    entries.push(e)
  }
  entries.sort((a, b) => a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model))
  return { entries, expiredLines, checkedAt: nowMs }
}

function readAll(): PaneReading[] {
  let state: ClaudePlansState
  try { state = readClaudePlansState() } catch { state = { activePlanByAgent: {}, plans: {} } }
  const out: PaneReading[] = []
  for (const agent of [MAIN_AGENT_ID, ...listAgentNames().filter((n) => n !== MAIN_AGENT_ID)]) {
    let banner: ModelLimitBanner | null | undefined
    let fleet = false
    let model: string | null = null
    try {
      if (agent !== MAIN_AGENT_ID && agentRunState(agent) !== 'running') {
        banner = undefined
      } else {
        const session = agent === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(agent)
        const pane = capturePane(session, agent === MAIN_AGENT_ID ? null : readAgentRemoteHost(agent))
        banner = pane == null ? undefined : findModelLimitBanner(pane)
      }
      fleet = agent !== MAIN_AGENT_ID && usesFleetToken(agent)
      try { model = readModelFor(agent) || null } catch { model = null }
    } catch (err) {
      logger.debug({ err, agent }, 'model-limit-watch: pane read failed')
      banner = undefined
    }
    out.push({ agent, banner, planId: planForAgent(agent, state, fleet), model })
  }
  return out
}

export function runModelLimitSweep(nowMs = Date.now()): ModelLimitsFile {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const next = sweepModelLimits(readModelLimits(), readAll(), nowMs, zone)
  atomicWriteFileSync(MODEL_LIMITS_PATH, JSON.stringify(next, null, 2) + '\n')
  return next
}

export function startModelLimitWatch(): NodeJS.Timeout {
  const tick = () => {
    try { runModelLimitSweep() } catch (err) { logger.warn({ err }, 'model-limit-watch: sweep failed') }
  }
  setTimeout(whileNotFrozen('model-limit-watch', tick), INITIAL_DELAY_MS)
  return setInterval(whileNotFrozen('model-limit-watch', tick), INTERVAL_MS)
}
