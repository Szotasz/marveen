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
  /** agent -> the banner line of an entry that already expired (ignored while still on screen). */
  expiredLines: Record<string, string>
  checkedAt: number
}

export const EMPTY_MODEL_LIMITS: ModelLimitsFile = { entries: [], expiredLines: {}, checkedAt: 0 }

export function readModelLimits(path = MODEL_LIMITS_PATH): ModelLimitsFile {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ModelLimitsFile>
    return {
      entries: Array.isArray(raw.entries) ? raw.entries : [],
      expiredLines: raw.expiredLines && typeof raw.expiredLines === 'object' ? raw.expiredLines : {},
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
