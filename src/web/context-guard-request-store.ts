import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { logger } from '../logger.js'
import { INITIAL_GUARD_STATE, type GuardState } from '../context-guard.js'
import { sessionReplaced } from './heavy-job-hold.js'

// CGUARDSEQPERSIST1220: an open handoff request ('await-handoff') survives a
// dashboard restart. The request tells the agent to write its handoff and STOP,
// so somebody has to follow it up: with the restart, or with the message that
// withdraws it. Lost with the process, neither came: measured 2026-12-23, the
// session compacted itself after the request, the dashboard restarted, the new
// guard saw a healthy context and said nothing, and the agent stood idle.

export const OPEN_REQUESTS_PATH = join(PROJECT_ROOT, 'store', 'context-guard-open-requests.json')

/** How long after its deadline a persisted request is still taken up. */
export const OPEN_REQUEST_TTL_MS = 30 * 60_000

export interface OpenRequest {
  /** Pane leader pids of the session the request went to. */
  panes: number[]
  state: GuardState
}

export type OpenRequestMap = Record<string, OpenRequest>

type Kind = 'number' | 'boolean' | 'string'

// Exhaustive on purpose: a field added to GuardState does not compile until it
// is listed here, so it cannot be lost in a dashboard restart unnoticed.
const FIELDS = {
  deadlineMs: 'number',
  cooldownUntilMs: 'number',
  saturatedStreak: 'number',
  staleRefreshCount: 'number',
  handoffParkedByLimit: 'boolean',
  handoffRequestReason: 'string',
  requestUnsent: 'boolean',
  idleFlushSequence: 'boolean',
  sizeSequence: 'boolean',
  sizeLowStreak: 'number',
  requestedAtMs: 'number',
  requestSession: 'string',
  busyOverdueWarned: 'boolean',
  backgroundDeferSinceMs: 'number',
  backgroundWaitStreak: 'number',
} satisfies Record<Exclude<keyof GuardState, 'phase' | 'handoffMtimeAtRequest' | 'handoffStaleMinutes'>, Kind>

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Null unless every field present has its own type: a half-read request must not steer a restart. */
function parseState(v: unknown): GuardState | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.phase !== 'await-handoff' || !isNumber(o.deadlineMs)) return null
  if (o.handoffMtimeAtRequest !== null && !isNumber(o.handoffMtimeAtRequest)) return null
  const fields: Record<string, unknown> = {}
  for (const [key, kind] of Object.entries(FIELDS)) {
    const value = o[key]
    if (value === undefined) continue
    if (kind === 'number' ? !isNumber(value) : typeof value !== kind) return null
    fields[key] = value
  }
  return { ...INITIAL_GUARD_STATE, ...fields, phase: 'await-handoff', handoffMtimeAtRequest: o.handoffMtimeAtRequest }
}

export function parseOpenRequests(raw: unknown): OpenRequestMap {
  const out: OpenRequestMap = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = (v ?? {}) as Record<string, unknown>
    const state = parseState(e.state)
    if (!state || !Array.isArray(e.panes) || e.panes.length === 0 || !e.panes.every(isNumber)) {
      logger.warn({ name }, 'context-guard: a persisted handoff request is malformed, dropping it')
      continue
    }
    out[name] = { panes: e.panes, state }
  }
  return out
}

/** A missing file is the normal "nothing open"; anything else unreadable is said, and reads as empty. */
export function readOpenRequests(path: string = OPEN_REQUESTS_PATH): OpenRequestMap {
  try {
    return parseOpenRequests(JSON.parse(readFileSync(path, 'utf-8')))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({ path, error: (err as Error).message }, 'context-guard: open-requests file unreadable, treating it as empty')
    }
    return {}
  }
}

export function writeOpenRequests(map: OpenRequestMap, path: string = OPEN_REQUESTS_PATH): void {
  atomicWriteFileSync(path, JSON.stringify(map, null, 2))
}

export const SESSION_NOT_READABLE = 'session not readable'

/** Why a persisted request may not be taken up, or null when it may. `panes`: the session's now, null = not readable. */
export function requestDropReason(req: OpenRequest, panes: number[] | null, nowMs: number): string | null {
  if (nowMs >= req.state.deadlineMs + OPEN_REQUEST_TTL_MS) return 'too old'
  if (!panes) return SESSION_NOT_READABLE
  if (sessionReplaced(req.panes, panes)) return 'session replaced'
  return null
}
