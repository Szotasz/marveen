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
import { join } from 'node:path'
import { readdirSync, statSync, openSync, readSync, closeSync, readFileSync, realpathSync } from 'node:fs'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { transcriptDirsFor } from './channel-intake-monitor.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { listAgentNames, readAgentRemoteHost } from './agent-config.js'
import { agentRunState, agentSessionName, capturePane, FLEET_OAUTH_TOKEN_PATH } from './agent-process.js'
import { readClaudePlans } from './claude-plans.js'
import { resolveOauthTokenFileSetting } from './agent-oauth-token-file.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { readClaudePlansState, type ClaudePlansState } from './claude-plans-state.js'
import { usesFleetToken } from './claude-plan-fleet-wiring.js'
import { whileNotFrozen } from './fleet-freeze.js'
import { readModelFor } from './model-fallback-runner.js'
import { MODEL_LIMITS_PATH, readModelLimits, type ModelLimitEntry, type ModelLimitsFile } from './model-limit-store.js'
import { findModelLimitBanner, parseModelLimitLine, resetsAtFrom, type ModelLimitBanner } from '../model-limit-banner.js'

export { MODEL_LIMITS_PATH, readModelLimits, EMPTY_MODEL_LIMITS, liveModelLimits } from './model-limit-store.js'
export type { ModelLimitEntry, ModelLimitsFile } from './model-limit-store.js'

const INITIAL_DELAY_MS = 40_000
const INTERVAL_MS = 120_000
export const UNKNOWN_RESET_KEEP_MS = 6 * 3_600_000

/**
 * The plan an agent's limit belongs to: its recorded plan (activePlanByAgent), then the fleet plan of the last
 * fleet rotation for a fleet-token agent, then the plan whose owner-set `tokenFile` is the token file the agent
 * runs with (its own oauthTokenFile, or the fleet token file). Paths are compared, never token contents.
 */
export function planForAgent(
  agent: string, state: ClaudePlansState, fleetAgent: boolean,
  tokenFile: string | null = null, plans: Array<{ id: string; tokenFile?: string }> = [],
): string | null {
  const direct = state.activePlanByAgent?.[agent]
  if (direct) return direct
  if (fleetAgent && state.fleet?.fleetPlanId) return state.fleet.fleetPlanId
  if (tokenFile) {
    const hits = plans.filter((p) => p.tokenFile && samePath(p.tokenFile, tokenFile))
    if (hits.length === 1) return hits[0].id               // two plans claiming one file: no guess
  }
  return null
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true
  try { return realpathSync(a) === realpathSync(b) } catch { return false }
}

/** A limit the agent's own transcript recorded, with the record's time (Revizor P3). */
export interface TranscriptLimit {
  banner: ModelLimitBanner
  atMs: number
}

export interface PaneReading {
  agent: string
  /** Sub-agent limits from the agent's session transcript (harness task notifications), newest last. */
  events?: TranscriptLimit[]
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
/** Expired-key bookkeeping (Revizor P4). A key older than this is dropped (the transcript lookback is far shorter). */
const EXPIRED_KEY_KEEP_MS = 6 * 3_600_000

export function sweepModelLimits(prev: ModelLimitsFile, readings: PaneReading[], nowMs: number, localZone: string): ModelLimitsFile {
  const expiredLines: Record<string, string[]> = {}
  for (const [a, v] of Object.entries(prev.expiredLines ?? {})) expiredLines[a] = Array.isArray(v) ? [...v] : [String(v)]
  const isExpired = (agent: string, k: string): boolean => (expiredLines[agent] ?? []).includes(k)
  // Both shapes of a limit that reset: the bare line (a stale banner still on the pane) and the event key.
  const markExpired = (agent: string, line: string, atMs: number | null): void => {
    const keys = new Set(expiredLines[agent] ?? [])
    keys.add(line)
    if (atMs !== null) keys.add(line + '@' + atMs)
    expiredLines[agent] = [...keys]
  }
  const byKey = new Map(prev.entries.map((e) => [e.agent + '\u0000' + e.model, { ...e }]))
  for (const r of readings) {
    // Transcript events first: a harness task notification is the agent's own, and its time is the record's,
    // so the reset is read relative to when it happened, not when the sweep saw it (Revizor P3).
    for (const ev of r.events ?? []) {
      const b = ev.banner
      if (isExpired(r.agent, b.line + '@' + ev.atMs)) continue
      const key = r.agent + '\u0000' + b.model
      const cur = byKey.get(key)
      if (cur && cur.firstSeenAt === ev.atMs && cur.line === b.line) {
        cur.lastSeenAt = nowMs
        continue
      }
      if (cur && cur.firstSeenAt > ev.atMs) continue // an older event than the one already kept
      const resetsAt = resetsAtFrom(b.resetsText, ev.atMs, localZone)
      if (resetsAt !== null && resetsAt <= nowMs) {
        markExpired(r.agent, b.line, ev.atMs)
        continue
      }
      byKey.set(key, {
        agent: r.agent, model: b.model, line: b.line, resetsText: b.resetsText, resetsAt,
        firstSeenAt: ev.atMs, lastSeenAt: nowMs, planId: r.planId,
      })
    }
    if (r.banner === undefined) continue // not read: keep what we had
    const b = r.banner
    if (!b) {
      // The stale banner left the pane: forget the bare lines, keep the event keys (the transcript still holds them).
      const left = (expiredLines[r.agent] ?? []).filter((k) => k.includes('@'))
      if (left.length) expiredLines[r.agent] = left
      else delete expiredLines[r.agent]
      continue
    }
    if (isExpired(r.agent, b.line)) continue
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
      markExpired(e.agent, e.line, e.firstSeenAt)
      continue
    }
    if (e.resetsAt === null && nowMs - e.lastSeenAt > UNKNOWN_RESET_KEEP_MS) continue
    entries.push(e)
  }
  // Drop event keys far older than any transcript lookback, so the list cannot grow without bound.
  for (const [a, keys] of Object.entries(expiredLines)) {
    const kept = keys.filter((k) => { const at = Number(k.slice(k.lastIndexOf('@') + 1)); return !k.includes('@') || !Number.isFinite(at) || nowMs - at < EXPIRED_KEY_KEEP_MS })
    if (kept.length) expiredLines[a] = kept
    else delete expiredLines[a]
  }
  entries.sort((a, b) => a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model))
  return { entries, expiredLines, checkedAt: nowMs }
}

export const TRANSCRIPT_LOOKBACK_MS = 20 * 60_000
const TRANSCRIPT_TAIL_BYTES = 512 * 1024

/**
 * Model limits in transcript lines (JSONL), from records only the harness writes, so a peer message or a quote
 * cannot fake one:
 * - the API error record itself (type assistant, isApiErrorMessage true, error rate_limit or status 429). Measured
 *   2026-12-02 in a sub-agent transcript (subagents/agent-*.jsonl, isSidechain true, model "<synthetic>"), its
 *   text is the bare limit line; a sidechain record is a sub-agent's limit;
 * - a task notification in the parent (origin.kind === 'task-notification') whose summary carries the limit.
 */
export function limitsFromTranscriptLines(lines: string[], sinceMs: number): TranscriptLimit[] {
  const out: TranscriptLimit[] = []
  for (const line of lines) {
    if (line.includes('"isApiErrorMessage":true')) {
      let rec: { type?: string; timestamp?: string; isApiErrorMessage?: boolean; isSidechain?: boolean; error?: string;
        apiErrorStatus?: number; message?: { content?: unknown } }
      try { rec = JSON.parse(line) } catch { continue }
      if (rec.type !== 'assistant' || rec.isApiErrorMessage !== true) continue
      if (rec.error !== 'rate_limit' && rec.apiErrorStatus !== 429) continue
      const at = Date.parse(rec.timestamp ?? '')
      if (!Number.isFinite(at) || at < sinceMs) continue
      const c = rec.message?.content
      const text = typeof c === 'string' ? c
        : Array.isArray(c) ? c.map((x) => (x && typeof x === 'object' && 'text' in x ? String((x as { text: unknown }).text) : '')).join('\n') : ''
      for (const l of text.split('\n')) {
        const b = parseModelLimitLine(l)
        if (b) { out.push({ banner: { ...b, source: rec.isSidechain ? 'subagent' : 'banner' }, atMs: at }); break }
      }
      continue
    }
    if (!line.includes('task-notification') || !line.includes('Agent terminated early')) continue
    let rec: { type?: string; timestamp?: string; origin?: { kind?: string }; message?: { content?: unknown } }
    try { rec = JSON.parse(line) } catch { continue }
    if (rec.type !== 'user' || rec.origin?.kind !== 'task-notification') continue
    const at = Date.parse(rec.timestamp ?? '')
    if (!Number.isFinite(at) || at < sinceMs) continue
    const c = rec.message?.content
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.map((x) => (x && typeof x === 'object' && 'text' in x ? String((x as { text: unknown }).text) : '')).join('\n') : ''
    const sm = /<summary>([\s\S]*?)<\/summary>/.exec(text)
    const banner = findModelLimitBanner(sm ? sm[1] : text)
    if (banner && banner.source === 'subagent') out.push({ banner, atMs: at })
  }
  return out
}

export function transcriptLimits(agent: string, nowMs: number): TranscriptLimit[] {
  const since = nowMs - TRANSCRIPT_LOOKBACK_MS
  const out: TranscriptLimit[] = []
  for (const dir of transcriptDirsFor(agent, PROJECT_ROOT)) {
    // Session transcripts, plus each session's sub-agent transcripts (<session>/subagents/*.jsonl).
    let paths: string[] = []
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith('.jsonl')) paths.push(join(dir, f))
        else {
          try { paths.push(...readdirSync(join(dir, f, 'subagents')).filter((x) => x.endsWith('.jsonl')).map((x) => join(dir, f, 'subagents', x))) } catch { /* no sub-agents */ }
        }
      }
    } catch { continue }
    for (const path of paths) {
      try {
        const st = statSync(path)
        if (st.mtimeMs < since) continue
        const start = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES)
        const fd = openSync(path, 'r')
        try {
          const buf = Buffer.alloc(st.size - start)
          readSync(fd, buf, 0, buf.length, start)
          out.push(...limitsFromTranscriptLines(buf.toString('utf-8').split('\n'), since))
        } finally { closeSync(fd) }
      } catch { /* unreadable file: skip */ }
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs)
}

/** The token file an agent's session runs with: its own oauthTokenFile, else the fleet token file; null if unknown. */
function agentTokenFile(agent: string, fleet: boolean): string | null {
  if (agent === MAIN_AGENT_ID) return null
  try {
    const setting = resolveOauthTokenFileSetting(readFileSync(join(PROJECT_ROOT, 'agents', agent, 'agent-config.json'), 'utf-8'))
    if (setting.state === 'set') return setting.path
    if (setting.state === 'invalid') return null
  } catch { /* no config: treated as unset */ }
  return fleet ? FLEET_OAUTH_TOKEN_PATH : null
}

function readAll(): PaneReading[] {
  let state: ClaudePlansState
  try { state = readClaudePlansState() } catch { state = { activePlanByAgent: {}, plans: {} } }
  let plans: Array<{ id: string; tokenFile?: string }> = []
  try { plans = readClaudePlans() } catch { plans = [] }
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
    let events: TranscriptLimit[] = []
    try { events = transcriptLimits(agent, Date.now()) } catch (err) { logger.debug({ err, agent }, 'model-limit-watch: transcript read failed') }
    out.push({ agent, banner, planId: planForAgent(agent, state, fleet, agentTokenFile(agent, fleet), plans), model, events })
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
