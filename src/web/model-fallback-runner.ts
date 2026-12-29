import { join } from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { hardRestartMarveenChannels } from './channel-monitor.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { isValidModelId, InvalidModelIdError } from '../model-id.js'
import {
  listAgentNames,
  readAgentRemoteHost,
  readAgentModel,
  writeAgentModel,
  agentLatestModel,
  readAgentLatestRecord,
  setAgentLatestFallback,
  resolveModelId,
  DEFAULT_MODEL,
  readJsonObjectForWrite,
} from './agent-config.js'
import {
  agentRunState,
  agentSessionName,
  restartAgentProcess,
  capturePane,
} from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { paneLooksIdle } from '../pane-state.js'
import { readModelFallbackConfig } from './model-fallback-store.js'
import { detectsUsageLimit, decideModelAction, usageLimitBannerLine, type ModelAction } from '../model-fallback.js'
import { resetsAtFrom } from '../model-limit-banner.js'
import { whileNotFrozen } from './fleet-freeze.js'
import { agentPlanKey } from './agent-plan-key.js'
import { fallbackHoldUntil } from './latest-model.js'
import { weeklyMeasuredSpent } from './weekly-spent.js'

// Drives the model-fallback-on-limit feature (see src/model-fallback.ts for the
// why and the pure decision logic). Mirrors the auto-restart runner: a 60s
// sweep, offset from the other watchers so tmux calls do not pile onto one tick.
//
// Per agent each tick: capture the pane, detect a plan usage-limit banner, ask
// the pure decision function what to do, and -- only when the pane is idle --
// rewrite the agent's model and respawn the session (keeping the conversation)
// so the new model takes effect. A revert climbs back to the primary once the
// agent has been limit-free past the configured window.

const INITIAL_DELAY_MS = 50_000
const INTERVAL_MS = 60_000

// agent name -> when we last downgraded it (ms). Absent => currently on primary.
// In-memory: a dashboard restart loses this, so a downgraded agent would not be
// auto-reverted until the next downgrade cycle. Acceptable; the agent keeps
// working on the fallback model, and the operator can revert manually.
const downgradedAt = new Map<string, number>()

// FALLBACKWEEKLY1223: a weekly limit outlives the revert window, so the agent climbed back once per window, met the limit
// and stepped down again, two restarts each time. A downgrade for one therefore keeps the reset it printed, and the
// revert waits for it (the window alone when it cannot be read). The limit is the plan's, so it holds only while the
// agent stays on that plan: a rotation is there to go on. In memory beside downgradedAt, with the same limit.
// WEEKLYBANNERTRUST1223: and only while the plan's measured week is spent (weeklyMeasuredSpent).
interface WeeklyHold { until: number; plan: string }
const weeklyHold = new Map<string, WeeklyHold>()
/** The plan on which the agent was last seen idle without a banner, since its last downgrade. A banner seen after that on
 *  the same plan is that plan's; any other may be an old line, of the plan before a switch or of a limit already waited out. */
const seenClearOn = new Map<string, string | null>()

const DAY_MS = 86_400_000

/** The reset a weekly-limit banner prints (epoch ms), or null: another limit, no readable time, or not within the week
 *  ahead (resetsAtFrom reads a date some days past as next year's). */
export function weeklyResetAt(pane: string, nowMs: number, localZone: string): number | null {
  const m = /\bweekly limit\b.*?\bresets\s+(?:at\s+)?([^·∙•]+)/i.exec(usageLimitBannerLine(pane) ?? '')
  const at = m ? resetsAtFrom(m[1].trim(), nowMs, localZone) : null
  return at !== null && at > nowMs && at <= nowMs + 7 * DAY_MS ? at : null
}

/** Until when a downgrade made now holds, null for the window alone (an unreadable plan too). */
function holdForDowngrade(name: string, pane: string, nowMs: number, onFirst: boolean): WeeklyHold | null {
  const plan = agentPlanKey(name)
  if (plan === null) return null
  const reset = seenClearOn.get(name) === plan ? weeklyResetAt(pane, nowMs, Intl.DateTimeFormat().resolvedOptions().timeZone) : null
  // One more step down keeps what the step before it waits for: the revert goes to the first model. An agent already on
  // that one (set back by hand) waits for nothing. What is measured now does not count here: it may still be from before
  // the limit, and only the way back asks it.
  const kept = onFirst ? 0 : fallbackHoldUntil(holdOf(name), () => plan, () => true) ?? 0
  const until = Math.max(reset ?? 0, kept)
  return until ? { until, plan } : null
}

const MAIN_SETTINGS_PATH = join(PROJECT_ROOT, '.claude', 'settings.json')
const MAIN_ENV_PATH = join(PROJECT_ROOT, '.env')

// The main agent's model does NOT live in one place, and writing the wrong one
// is silent. scripts/channels.sh resolves it as: MAIN_AGENT_MODEL from .env
// (per-install, gitignored) WINS over .claude/settings.json (tracked). That
// precedence exists on purpose -- editing the tracked file dirties the tree,
// blocks the update preflight's clean-tree check, and gets reverted by the next
// update.
//
// This runner used to write settings.json unconditionally. Measured 2026-09-11
// 13:17: it logged a downgrade of the main agent, wrote "model":"claude-sonnet-5"
// into the tracked settings.json, restarted -- and the process came back on
// claude-opus-5[1m], because .env won. So the main agent was NOT protected at
// all (a real limit would have left it deaf rather than downgraded), the tracked
// file was left dirty, and every status surface still named the old model.
//
// Both accessors below now follow the launch path's precedence, so what we read
// and write is what the next launch will actually use.
function mainEnvModel(): string | null {
  try {
    const line = readFileSync(MAIN_ENV_PATH, 'utf-8')
      .split('\n')
      .reverse()
      .find((l) => /^\s*MAIN_AGENT_MODEL\s*=/.test(l))
    if (!line) return null
    const v = line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')
    // An EMPTY MAIN_AGENT_MODEL deliberately does not shadow settings.json --
    // channels.sh has the same rule (scripts/__tests__/channels-main-model.test.sh).
    return v.length > 0 ? v : null
  } catch {
    return null
  }
}

function writeMainEnvModel(model: string): boolean {
  let raw: string
  try { raw = readFileSync(MAIN_ENV_PATH, 'utf-8') } catch { return false }
  const lines = raw.split('\n')
  let idx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*MAIN_AGENT_MODEL\s*=/.test(lines[i] as string)) { idx = i; break }
  }
  if (idx < 0) return false
  lines[idx] = `MAIN_AGENT_MODEL=${model}`
  // .env holds secrets: keep its current mode. The atomic write creates a new
  // file, which would otherwise come out at the umask default (0644).
  let mode = 0o600
  try { mode = statSync(MAIN_ENV_PATH).mode & 0o777 } catch { /* keep 0600 */ }
  atomicWriteFileSync(MAIN_ENV_PATH, lines.join('\n'), { mode })
  return true
}

function readMainModel(): string {
  const fromEnv = mainEnvModel()
  if (fromEnv) return resolveModelId(fromEnv)
  try {
    const cfg = JSON.parse(readFileSync(MAIN_SETTINGS_PATH, 'utf-8'))
    return resolveModelId((cfg && typeof cfg.model === 'string' && cfg.model) || DEFAULT_MODEL)
  } catch {
    return DEFAULT_MODEL
  }
}

function writeMainModel(model: string): void {
  if (!isValidModelId(model)) throw new InvalidModelIdError(model)
  // Write where the launch will read. Only fall through to the tracked
  // settings.json when .env has no MAIN_AGENT_MODEL to honour -- otherwise the
  // write is a no-op the next launch ignores.
  if (mainEnvModel() && writeMainEnvModel(model)) return
  // JSONCLOBBER926: the main agent's settings.json is the most valuable file
  // in the install; an existing but corrupt copy is refused, not reset to
  // {model}. The refusal lands in the runner's catch as a warn and the
  // switch is skipped, which is the right outcome.
  const cfg: Record<string, unknown> = readJsonObjectForWrite(MAIN_SETTINGS_PATH)
  cfg.model = model
  atomicWriteFileSync(MAIN_SETTINGS_PATH, JSON.stringify(cfg, null, 2))
}

export function readModelFor(name: string): string {
  return name === MAIN_AGENT_ID ? readMainModel() : readAgentModel(name)
}

// Test seam (review follow-up): the .env precedence must be measurable.
export const _mainModelIoForTest = { readMainModel, writeMainModel }

function writeModelFor(name: string, model: string): void {
  if (name === MAIN_AGENT_ID) writeMainModel(model)
  else writeAgentModel(name, model)
}

// MODELLATEST1223: an agent on "always the newest ..." keeps its choice. The fallback model goes beside it, and the
// revert returns to the choice instead of the chain's first model. The record also holds the time of the downgrade.
function downgradedAtOf(name: string): number | null {
  if (name !== MAIN_AGENT_ID && agentLatestModel(name)) return readAgentLatestRecord(name)?.fallback?.at ?? null
  return downgradedAt.get(name) ?? null
}

function holdOf(name: string): { until?: number; plan?: string } | undefined {
  return name !== MAIN_AGENT_ID && agentLatestModel(name) ? readAgentLatestRecord(name)?.fallback : weeklyHold.get(name)
}

function holdUntilOf(name: string, nowMs: number): number | null {
  return fallbackHoldUntil(holdOf(name), () => agentPlanKey(name), (plan) => weeklyMeasuredSpent(plan, nowMs))
}

function applyModelAction(name: string, action: Exclude<ModelAction, { kind: 'none' }>, nowMs: number, hold: WeeklyHold | null = null): { inRecord: boolean } {
  const fallback = action.kind === 'downgrade' ? { model: action.model, at: nowMs, ...hold } : null
  if (name !== MAIN_AGENT_ID && setAgentLatestFallback(name, fallback)) return { inRecord: true }
  writeModelFor(name, action.model)
  return { inRecord: false }
}

export const modelFallbackIoForTest = {
  applyModelAction, downgradedAtOf, checkAgent,
  reset: () => { downgradedAt.clear(); weeklyHold.clear(); seenClearOn.clear() },
}

function sessionFor(name: string): string {
  return name === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(name)
}

async function restartFor(name: string): Promise<void> {
  if (name === MAIN_AGENT_ID) {
    // A fresh main relaunch re-reads .claude/settings.json (and thus the new
    // model). channels.sh always starts fresh for main, so a conversation is
    // not preserved here -- the model swap is what matters.
    //
    // Was a hardcoded `/bin/launchctl kickstart` (macOS-only), so on Linux the
    // usage-limit fallback could never actually swap main's model: it threw
    // ENOENT into the caller's catch. hardRestartMarveenChannels() keeps the
    // launchd path for macOS installs and its Linux respawn-pane path re-reads
    // settings.json the same way.
    const res = await hardRestartMarveenChannels()
    if (!res.ok) throw new Error(res.error ?? 'main channels hard restart failed')
  } else {
    // 'continue' (fresh: false) re-spawns with --continue so the conversation
    // survives the model swap.
    // RESTARTWAKE927: the demotion restarts a pane whose work stopped at the quota wall.
    await restartAgentProcess(name, { fresh: false, wake: { reason: 'model-fallback' } })
  }
}

async function checkAgent(name: string, nowMs: number, revertAfterMs: number, chain: string[]): Promise<void> {
  // Sub-agents must be up; the main session is launchd-managed (always present).
  if (name !== MAIN_AGENT_ID && agentRunState(name) !== 'running') return

  const session = sessionFor(name)
  const host = name === MAIN_AGENT_ID ? null : readAgentRemoteHost(name)
  const pane = capturePane(session, host)
  if (pane == null) return

  const limitDetected = detectsUsageLimit(pane)
  if (!limitDetected && paneLooksIdle(pane)) seenClearOn.set(name, agentPlanKey(name))
  const currentModel = readModelFor(name)
  const action = decideModelAction({
    limitDetected,
    currentModel,
    chain,
    downgradedAt: downgradedAtOf(name),
    now: nowMs,
    revertAfterMs,
    holdUntil: holdUntilOf(name, nowMs),
  })
  if (action.kind === 'none') return

  // Downgrade may run on a limit-paused pane (which reads idle); revert must not
  // cut a live turn. Both go through restart, so require idle for both.
  if (!paneLooksIdle(pane)) {
    logger.info({ name, action: action.kind }, 'model-fallback: action due but pane busy, deferring')
    return
  }

  try {
    const hold = action.kind === 'downgrade' ? holdForDowngrade(name, pane, nowMs, currentModel === chain[0]) : null
    const { inRecord } = applyModelAction(name, action, nowMs, hold)
    await restartFor(name)
    if (action.kind === 'downgrade' && !inRecord) downgradedAt.set(name, nowMs)
    else downgradedAt.delete(name)
    if (hold && !inRecord) weeklyHold.set(name, hold)
    else weeklyHold.delete(name)
    if (action.kind === 'downgrade') seenClearOn.delete(name)
    logger.info(
      { name, from: currentModel, to: action.model, action: action.kind, ...(hold ? { until: new Date(hold.until).toISOString() } : {}) },
      'model-fallback: switched model',
    )
  } catch (err) {
    logger.warn({ err, name }, 'model-fallback: switch failed')
  }
}

export function startModelFallbackRunner(): NodeJS.Timeout {
  let tickRunning = false
  async function sweep() {
    // Re-entrancy guard: checkAgent/restartFor now await a real
    // restartAgentProcess (no longer a blocking execSync('sleep N')), so a
    // sweep with a restart in flight can still be running when the next
    // interval fires. Skip an overlapping tick; the next tick re-evaluates
    // every agent, so nothing is missed.
    if (tickRunning) {
      logger.debug('model-fallback: previous sweep still running, skipping this tick')
      return
    }
    tickRunning = true
    try {
      const cfg = readModelFallbackConfig()
      if (!cfg.enabled) {
        if (downgradedAt.size > 0) downgradedAt.clear() // re-seed cleanly if re-enabled
        weeklyHold.clear()
        seenClearOn.clear()
        return
      }
      const now = Date.now()
      const revertAfterMs = cfg.revertAfterMinutes * 60_000
      try { await checkAgent(MAIN_AGENT_ID, now, revertAfterMs, cfg.chain) }
      catch (err) { logger.debug({ err }, 'model-fallback: main check error') }
      for (const name of listAgentNames()) {
        try { await checkAgent(name, now, revertAfterMs, cfg.chain) }
        catch (err) { logger.debug({ err, agent: name }, 'model-fallback: agent check error') }
      }
    } finally {
      tickRunning = false
    }
  }
  setTimeout(whileNotFrozen('model-fallback', sweep), INITIAL_DELAY_MS)
  return setInterval(whileNotFrozen('model-fallback', sweep), INTERVAL_MS)
}
