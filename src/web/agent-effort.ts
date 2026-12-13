// Per-agent effort, persistent (AGENTEFFORT1211).
//
// The level lives where it already lived: the AGENT_EFFORT_LEVEL setting (#3176, config-registry.ts), a name=level map
// that the spawn writes into the agent's settings (project effortLevel + config-root env.CLAUDE_CODE_EFFORT_LEVEL).
// This module only edits ONE agent's entry in that map, keeping every other entry, so the chat command
// (`/model <agent> <effort>`) and the dashboard's per-agent select write the same thing the Settings page shows.
//
// When it takes effect: at the agent's next start. Measured in Claude Code 2.1.332: the env entry the spawn writes
// pins the session's effort ("Not applied: CLAUDE_CODE_EFFORT_LEVEL=... overrides effort this session"), so typing
// /effort into a running sub-agent does not change it. The main agent is the exception: its level is written only when
// it runs on its own config root (MAIN_AGENT_ISOLATED_CONFIG / MAIN_AGENT_CONFIG_DIR), never into the shared ~/.claude;
// the chat command also sends /effort to the main session (main-model.ts), as /model <effort> always did.

import { MAIN_AGENT_ID } from '../config.js'
import { AGENT_NAME_RE, EFFORT_LEVELS, effortLevelFor, ownEffortLevelFor, withAgentEffortLevel } from '../config-registry.js'
import { getEffectiveSettingValue, getOverridesFileState, setOverride } from '../settings-store.js'
import { logger } from '../logger.js'

export const AGENT_EFFORT_KEY = 'AGENT_EFFORT_LEVEL'

export interface AgentEffortView {
  /** The agent's own entry (name=level), or null: it has none. */
  own: string | null
  /** What the next start gets: the own entry, else the '*' entry, else null (the dashboard does not touch effort). */
  effective: string | null
}

export function isEffortLevel(v: unknown): v is (typeof EFFORT_LEVELS)[number] {
  return typeof v === 'string' && (EFFORT_LEVELS as readonly string[]).includes(v)
}

function currentValue(): string {
  try { return String(getEffectiveSettingValue(AGENT_EFFORT_KEY)) } catch { return '' }
}

export function readAgentEffort(agent: string): AgentEffortView {
  const v = currentValue()
  return { own: ownEffortLevelFor(v, agent), effective: effortLevelFor(v, agent) }
}

export type AgentEffortWrite =
  | { ok: true; changed: boolean; previous: AgentEffortView; now: AgentEffortView; value: string }
  | { ok: false; error: string }

export interface AgentEffortDeps {
  read: () => string
  write: (value: string) => { ok: boolean; error?: string }
  overridesUnreadable: () => string | null
  audit: (oldValue: string, newValue: string, actor: string) => void
}

export const liveAgentEffortDeps: AgentEffortDeps = {
  read: currentValue,
  write: (value) => setOverride(AGENT_EFFORT_KEY, value),
  overridesUnreadable: () => {
    const s = getOverridesFileState()
    return s.state === 'unreadable' ? (s.cause ?? 'unreadable') : null
  },
  audit: (oldValue, newValue, actor) => {
    // The Settings page's change log, as a POST /api/settings write would leave. Lazy import: db.js opens the
    // database at load, which a caller of the pure parts must not pay for.
    import('../db.js')
      .then(({ logConfigChange }) => logConfigChange(AGENT_EFFORT_KEY, oldValue, newValue, actor))
      .catch((err) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'agent-effort: config change not logged'))
  },
}

/**
 * Sets (level) or removes (null) one agent's own entry in AGENT_EFFORT_LEVEL. The agent name is checked by the caller
 * (it must exist); here only its shape. Refused, nothing written: an unreadable config-overrides.json (a write would
 * drop every other override in it), or a current value that is not valid (it is not rewritten blind).
 *
 * Removing an entry does not undo what an earlier start wrote into the agent's settings (see the AGENT_EFFORT_LEVEL
 * description): to go back, set the old level explicitly.
 */
export function writeAgentEffort(agent: string, level: string | null, actor: string, deps: AgentEffortDeps = liveAgentEffortDeps): AgentEffortWrite {
  if (!AGENT_NAME_RE.test(agent)) return { ok: false, error: `Érvénytelen ügynöknév: ${JSON.stringify(agent.slice(0, 60))}` }
  if (level !== null && !isEffortLevel(level)) return { ok: false, error: `Az effort csak ${EFFORT_LEVELS.join('|')} lehet.` }
  const unreadable = deps.overridesUnreadable()
  if (unreadable) return { ok: false, error: `A config-overrides.json nem olvasható (${unreadable}), ezért nem írom felül.` }
  const current = deps.read()
  const previous = { own: ownEffortLevelFor(current, agent), effective: effortLevelFor(current, agent) }
  const next = withAgentEffortLevel(current, agent, level)
  if (next === null) {
    return { ok: false, error: `Az ${AGENT_EFFORT_KEY} mostani értéke érvénytelen, ezért nem írom át; javítsd a Beállítások oldalon.` }
  }
  const now = { own: ownEffortLevelFor(next, agent), effective: effortLevelFor(next, agent) }
  if (next === current.trim()) return { ok: true, changed: false, previous, now, value: next }
  const w = deps.write(next)
  if (!w.ok) return { ok: false, error: w.error ?? 'a beállítás nem írható' }
  deps.audit(current, next, actor)
  logger.info({ agent, level, actor, value: next }, 'agent-effort: AGENT_EFFORT_LEVEL entry written (next start)')
  return { ok: true, changed: true, previous, now, value: next }
}

/** One owner-facing line: what the agent gets at its next start, and for the main agent whether a start reads it. */
export function effortWhenText(agent: string, mainOwnConfigDir: boolean): string {
  if (agent === MAIN_AGENT_ID && !mainOwnConfigDir) {
    return 'A fő ügynök a közös ~/.claude-ot használja, oda nem írok: újraindulás után a tartós szint nem jut el hozzá (csak saját config-gyökérrel: MAIN_AGENT_ISOLATED_CONFIG vagy MAIN_AGENT_CONFIG_DIR).'
  }
  return 'Az ügynök következő indításakor lép életbe, és minden újraindulás után megmarad.'
}

// ---- GET/PUT /api/agents/:name/effort (the dashboard's per-agent select) -------------------------------------------

export interface AgentEffortPayload {
  agent: string
  /** The agent's own entry, or null. */
  effortLevel: string | null
  /** What its next start gets (own, else '*'), or null. */
  effortLevelEffective: string | null
  levels: readonly string[]
  /** Main agent on the shared ~/.claude: the level is saved but no start reads it (see effortWhenText). */
  mainSharedConfig: boolean
}

export function agentEffortPayload(agent: string, mainOwnConfigDir: boolean): AgentEffortPayload {
  const v = readAgentEffort(agent)
  return {
    agent, effortLevel: v.own, effortLevelEffective: v.effective, levels: EFFORT_LEVELS,
    mainSharedConfig: agent === MAIN_AGENT_ID && !mainOwnConfigDir,
  }
}

/**
 * The PUT's decision, without HTTP: body { level: <level> | null | '' } ('' and null remove the agent's own entry).
 * The caller has checked the owner gate and that the agent exists.
 */
export function agentEffortPut(agent: string, body: unknown, mainOwnConfigDir: boolean, deps: AgentEffortDeps = liveAgentEffortDeps):
  { status: number; body: Record<string, unknown> } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'Request body must be a JSON object.' } }
  const keys = Object.keys(body as Record<string, unknown>)
  const unknown = keys.filter((k) => k !== 'level')
  if (unknown.length || !keys.includes('level')) {
    return { status: 400, body: { error: `Expected exactly {"level": <${EFFORT_LEVELS.join('|')}> | null}.`, rejected: unknown } }
  }
  const raw = (body as { level: unknown }).level
  const level = raw === null || raw === '' ? null : raw
  if (level !== null && !isEffortLevel(level)) return { status: 400, body: { error: `level must be one of ${EFFORT_LEVELS.join('|')}, or null` } }
  const w = writeAgentEffort(agent, level, 'dashboard', deps)
  if (!w.ok) return { status: 409, body: { error: w.error } }
  return {
    status: 200,
    body: {
      ok: true, changed: w.changed, agent, effortLevel: w.now.own, effortLevelEffective: w.now.effective,
      appliesAt: 'next-start', mainSharedConfig: agent === MAIN_AGENT_ID && !mainOwnConfigDir,
    },
  }
}
