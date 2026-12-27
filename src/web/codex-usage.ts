// Token usage and quota of Codex-engine agents, read from the rollout files Codex writes under each
// agent's own CODEX_HOME (sessions/YYYY/MM/DD/rollout-*.jsonl). Only numbers, the model id, the session
// id and timestamps are taken: no prompt or answer text.
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { basename, join } from 'node:path'
import { listAgentNames, readAgentEngineConfigSafe } from './agent-config.js'
import { codexHomeFor } from './agent-engine.js'
import { MAIN_AGENT_ID } from '../config.js'

export interface CodexCall {
  sessionId: string
  timestamp: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  /** Reasoning tokens; already part of outputTokens. */
  thinkingTokens: number
  model: string | null
  /** Position of the call in its rollout file, from 1. The file only grows, so a re-read numbers it the same. */
  seq: number
}

export interface CodexSource {
  agent: string
  sessionsDir: string
}

export function discoverCodexSources(): CodexSource[] {
  const sources: CodexSource[] = []
  // The main agent is not in the agent list; it counts when it has a Codex home of its own.
  for (const agent of new Set([MAIN_AGENT_ID, ...listAgentNames()])) {
    try {
      const cfg = readAgentEngineConfigSafe(agent)
      if (agent === MAIN_AGENT_ID ? !cfg.codexConfigDir : cfg.engine !== 'codex') continue
      sources.push({ agent, sessionsDir: join(cfg.codexConfigDir || codexHomeFor(agent), 'sessions') })
    } catch { /* an unreadable agent is skipped, the rest are measured */ }
  }
  return sources
}

/** Rollout files under `dir`. Symlinks are not followed: the tree is written by the agent. */
export function findRolloutFiles(dir: string): string[] {
  const files: string[] = []
  const scan = (d: string) => {
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isDirectory()) scan(full)
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) files.push(full)
    }
  }
  scan(dir)
  return files
}

async function* rolloutEvents(filePath: string): AsyncGenerator<any> {
  const rl = createInterface({ input: createReadStream(filePath, { encoding: 'utf-8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    try {
      const obj = JSON.parse(line)
      if (obj && typeof obj === 'object') yield obj
    } catch { /* a half-written last line */ }
  }
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

/** One row per model call, from `last_token_usage`; the cumulative total only tells a repeated event apart.
 *  The whole file is read every time it grows (the model and the running total live in earlier lines);
 *  the caller's unique index absorbs the rows already stored. */
export async function parseRolloutFile(filePath: string): Promise<CodexCall[]> {
  const calls: CodexCall[] = []
  let sessionId = basename(filePath, '.jsonl')
  let model: string | null = null
  let previousTotal: string | null = null
  for await (const obj of rolloutEvents(filePath)) {
    const p = obj.payload
    if (!p) continue
    if (obj.type === 'session_meta' && typeof p.id === 'string') sessionId = p.id
    if (obj.type === 'turn_context' && typeof p.model === 'string') model = p.model
    if (p.type !== 'token_count' || !p.info?.last_token_usage) continue
    const total = JSON.stringify(p.info.total_token_usage ?? null)
    if (p.info.total_token_usage && total === previousTotal) continue
    previousTotal = total
    const ts = Date.parse(obj.timestamp)
    if (!ts) continue
    const u = p.info.last_token_usage
    const cached = count(u.cached_input_tokens)
    const cacheWrite = count(u.cache_write_input_tokens)
    const call: CodexCall = {
      sessionId,
      timestamp: Math.floor(ts / 1000),
      // Codex counts cached and cache-written tokens inside input_tokens.
      inputTokens: Math.max(0, count(u.input_tokens) - cached - cacheWrite),
      outputTokens: count(u.output_tokens),
      cacheReadTokens: cached,
      cacheCreationTokens: cacheWrite,
      thinkingTokens: count(u.reasoning_output_tokens),
      model,
      seq: calls.length + 1,
    }
    if (call.inputTokens + call.outputTokens + call.cacheReadTokens + call.cacheCreationTokens === 0) continue
    calls.push(call)
  }
  return calls
}

export interface CodexLimitWindow {
  windowMinutes: number
  usedPercent: number
  /** Unix seconds, null when the reading carries none. */
  resetsAt: number | null
  /** The window has reset since the reading: the percentage is the old window's. */
  expired: boolean
}

/** Why a live read did not give numbers. Fixed codes only: never a child error or its output. */
export type CodexLiveError = 'timeout' | 'no_login' | 'unsafe' | 'login_changed' | 'protocol' | 'invalid' | 'failed'

export interface CodexAgentLimits {
  /** Set by the Refresh path: 'live' is a fresh read, 'fallback' is the log reading (liveError says why). */
  source?: 'live' | 'fallback'
  liveError?: CodexLiveError
  agent: string
  planType: string | null
  /** Unix seconds of the event the numbers come from, null when there is no reading. */
  readAt: number | null
  /** The reading is older than CODEX_STALE_AFTER_SEC: the agent may have used more since. */
  stale: boolean
  windows: CodexLimitWindow[]
}

export const CODEX_STALE_AFTER_SEC = 3600

async function lastRateLimits(filePath: string): Promise<{ limits: any; readAt: number } | null> {
  let last: { limits: any; readAt: number } | null = null
  for await (const obj of rolloutEvents(filePath)) {
    const limits = obj.payload?.rate_limits
    const ts = Date.parse(obj.timestamp)
    if (limits && (limits.primary || limits.secondary) && ts) last = { limits, readAt: Math.floor(ts / 1000) }
  }
  return last
}

export async function getCodexLimits(nowSec: number, sources: CodexSource[] = discoverCodexSources()): Promise<CodexAgentLimits[]> {
  const out: CodexAgentLimits[] = []
  for (const { agent, sessionsDir } of sources) {
    const files = findRolloutFiles(sessionsDir)
      .map((f) => { try { return { f, mtime: statSync(f).mtimeMs } } catch { return null } })
      .filter((x): x is { f: string; mtime: number } => x !== null)
      .sort((a, b) => b.mtime - a.mtime)
    let reading: { limits: any; readAt: number } | null = null
    for (const { f } of files) {
      try { reading = await lastRateLimits(f) } catch { reading = null }
      if (reading) break
    }
    const windows: CodexLimitWindow[] = []
    for (const key of ['primary', 'secondary']) {
      const w = reading?.limits?.[key]
      if (!w || typeof w.used_percent !== 'number') continue
      const resetsAt = typeof w.resets_at === 'number' ? w.resets_at : null
      windows.push({
        windowMinutes: count(w.window_minutes),
        usedPercent: w.used_percent,
        resetsAt,
        expired: resetsAt !== null && resetsAt <= nowSec,
      })
    }
    out.push({
      agent,
      planType: typeof reading?.limits?.plan_type === 'string' ? reading.limits.plan_type : null,
      readAt: reading?.readAt ?? null,
      stale: reading !== null && nowSec - reading.readAt > CODEX_STALE_AFTER_SEC,
      windows,
    })
  }
  return out
}
