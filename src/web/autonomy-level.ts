// One autonomy category's level, for a SERVER-side gate (MARVEENGAPS1020 (a)).
//
// The levels in store/autonomy-config.json (1 = only report, 2 = propose and
// wait for approval, 3 = act and report) were until now read only by agent
// prompts and the email approval hook. A route that enforces a level reads it
// here. A missing or unreadable config, or a missing key, is level 1: the level
// the seed-config ships for every category, so a deleted or broken config never
// switches a gate to its most permissive setting (docs/heartbeat-autonomy.md).
// `maxLevel` caps the configured level, as the dashboard does.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT, STORE_DIR } from '../config.js'

export type AutonomyLevel = 1 | 2 | 3
export interface AutonomyReading {
  level: AutonomyLevel
  source: 'config' | 'missing-key' | 'missing-config' | 'unreadable'
}

export function autonomyConfigPath(): string {
  return join(STORE_DIR, 'autonomy-config.json')
}

export function readAutonomyLevel(key: string, path: string = autonomyConfigPath()): AutonomyReading {
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch (err) {
    return { level: 1, source: (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing-config' : 'unreadable' }
  }
  try {
    const cfg = JSON.parse(text) as { categories?: Array<{ key?: unknown; level?: unknown; maxLevel?: unknown }> }
    const cat = (cfg.categories ?? []).find((c) => c && c.key === key)
    if (!cat) return { level: 1, source: 'missing-key' }
    const raw = Number(cat.level)
    if (!Number.isInteger(raw)) return { level: 1, source: 'unreadable' }
    const cap = Number.isInteger(cat.maxLevel) ? (cat.maxLevel as number) : 3
    const level = Math.max(1, Math.min(3, raw, cap)) as AutonomyLevel
    return { level, source: 'config' }
  } catch {
    return { level: 1, source: 'unreadable' }
  }
}

/** The category keys a config file lists; null when it cannot be read or lists none. */
function categoryKeys(path: string): Set<unknown> | null {
  try {
    const { categories } = JSON.parse(readFileSync(path, 'utf-8')) as { categories?: unknown }
    const keys = Array.isArray(categories) ? categories.map((c: { key?: unknown } | null) => c?.key).filter((k) => typeof k === 'string') : []
    return keys.length > 0 ? new Set(keys) : null
  } catch {
    return null
  }
}

/** GROMZOPERMCHG1217 (slice 3): how a category stands in this machine's rules, for a card the owner can approve.
 *  'level_1': only reported, never done on an approval; a category the shipped config has and this machine's lacks is
 *  one too. 'unknown': neither config has it. 'unreadable': the rules cannot be told, so nothing may be read as unknown. */
export type CategoryStanding = 'known' | 'unknown' | 'level_1' | 'unreadable'
export function categoryStanding(key: string, path: string = autonomyConfigPath(), seedPath: string = join(PROJECT_ROOT, 'seed-config', 'autonomy-config.json')): CategoryStanding {
  const { level, source } = readAutonomyLevel(key, path)
  if (source === 'config') return level === 1 ? 'level_1' : 'known'
  if (source !== 'missing-key' || !categoryKeys(path)) return 'unreadable'
  const shipped = categoryKeys(seedPath)
  if (!shipped) return 'unreadable'
  return shipped.has(key) ? 'level_1' : 'unknown'
}
