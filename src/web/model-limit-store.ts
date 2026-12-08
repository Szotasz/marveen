// The store side of model-limit-watch.ts: the file shape and its readers.
// Kept free of the pane/agent imports so the claude-plans routes can read it
// without pulling the whole process layer in.
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { PROJECT_ROOT } from '../config.js'

export const MODEL_LIMITS_PATH = join(PROJECT_ROOT, 'store', 'claude-model-limits.json')

export interface ModelLimitEntry {
  agent: string
  model: string
  line: string
  resetsText: string | null
  /** Epoch ms, or null when the tail could not be read safely. */
  resetsAt: number | null
  firstSeenAt: number
  lastSeenAt: number
  planId: string | null
}

export interface ModelLimitsFile {
  entries: ModelLimitEntry[]
  /**
   * agent -> keys of limits that already reset: the bare banner line (a stale pane banner) and "<line>@<record ms>"
   * (a transcript event still inside the lookback). Revizor P4: one string per agent lost a key when two expired.
   */
  expiredLines: Record<string, string[]>
  checkedAt: number
}

export const EMPTY_MODEL_LIMITS: ModelLimitsFile = { entries: [], expiredLines: {}, checkedAt: 0 }

export function readModelLimits(path = MODEL_LIMITS_PATH): ModelLimitsFile {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ModelLimitsFile>
    return {
      entries: Array.isArray(raw.entries) ? raw.entries : [],
      expiredLines: normaliseExpired(raw.expiredLines),
      checkedAt: typeof raw.checkedAt === 'number' ? raw.checkedAt : 0,
    }
  } catch {
    return { ...EMPTY_MODEL_LIMITS, expiredLines: {} }
  }
}

/** The entries still in force right now (an expired one is hidden even before the next sweep). */
export function liveModelLimits(file: ModelLimitsFile, nowMs: number): ModelLimitEntry[] {
  return file.entries.filter((e) => e.resetsAt === null || e.resetsAt > nowMs)
}

/** Older files kept one string per agent; read both shapes as a list. */
export function normaliseExpired(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [agent, v] of Object.entries(raw as Record<string, unknown>)) {
    const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    if (list.length) out[agent] = list
  }
  return out
}
