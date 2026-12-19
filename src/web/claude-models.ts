import { baseModelId, CLAUDE_MODEL_MIN_CLI, type ClaudeSupportSummary } from '../claude-cli-support.js'
import { humanModelLabel } from './model-suggest.js'

/**
 * The Claude models the dashboard offers, newest first within each family.
 * `/api/models/available` serves this list, and the model-upgrade hint
 * (newerClaudeModel) reads it to find the newest model of a family. Keep it in
 * sync with the static <option> elements in web/index.html.
 */
export interface ClaudePickerModel {
  id: string
  label: string
  minCli?: string
}

export const CLAUDE_PICKER_MODELS: readonly ClaudePickerModel[] = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2 (legújabb Fable)', minCli: CLAUDE_MODEL_MIN_CLI['claude-fable-5-2'].minCli },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', minCli: CLAUDE_MODEL_MIN_CLI['claude-fable-5-1'].minCli },
  // Opus 5.5: ONLY the 1M variant (owner decision 2026-09-23). The gate table is keyed on the
  // base id, so the [1m] variant inherits the 2.1.280 minimum -- pinned in picker-cli-gate.test.ts.
  { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M kontextus, legújabb Opus)', minCli: CLAUDE_MODEL_MIN_CLI['claude-opus-5-5'].minCli },
  { id: 'claude-opus-5', label: 'Opus 5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 (legújabb Sonnet)', minCli: CLAUDE_MODEL_MIN_CLI['claude-sonnet-5-5'].minCli },
  { id: 'claude-sonnet-5', label: 'Sonnet 5' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { id: 'claude-fable-5', label: 'Fable 5' },
  { id: 'claude-opus-4-8[1m]', label: 'Opus 4.8 (1M kontextus)' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 (legújabb Haiku, leggyorsabb)', minCli: CLAUDE_MODEL_MIN_CLI['claude-haiku-5-5'].minCli },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
]

export type ClaudeFamily = 'opus' | 'sonnet' | 'haiku' | 'fable'

export interface NewerModel {
  id: string
  label: string
  /** The installed (measured) Claude CLI cannot launch this model yet. */
  cliTooOld: boolean
}

/**
 * `claude-haiku-4-5-20251001` -> haiku 4.5, `claude-opus-4-8[1m]` -> opus 4.8,
 * `claude-opus-5` -> opus 5.0. Anything that is not a Claude family id -> null.
 */
export function claudeFamilyVersion(model: string): { family: ClaudeFamily; version: [number, number] } | null {
  const id = baseModelId(String(model ?? '')).replace(/-\d{8}$/, '')
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?$/.exec(id)
  if (!m) return null
  return { family: m[1] as ClaudeFamily, version: [Number(m[2]), m[3] === undefined ? 0 : Number(m[3])] }
}

function compareVersion(a: [number, number], b: [number, number]): number {
  return a[0] - b[0] || a[1] - b[1]
}

/**
 * The newest picker model of the same family, when it is strictly newer than
 * `model`. Never switches anything; the caller only shows a hint. An
 * unmeasured CLI fails open (cliTooOld false), as the picker does.
 */
export function newerClaudeModel(model: string, support: ClaudeSupportSummary | null): NewerModel | null {
  const current = claudeFamilyVersion(model)
  if (!current) return null
  let best: { id: string; version: [number, number] } | null = null
  for (const entry of CLAUDE_PICKER_MODELS) {
    const parsed = claudeFamilyVersion(entry.id)
    if (!parsed || parsed.family !== current.family) continue
    if (!best || compareVersion(parsed.version, best.version) > 0) best = { id: entry.id, version: parsed.version }
  }
  if (!best || compareVersion(best.version, current.version) <= 0) return null
  const base = baseModelId(best.id)
  const cliTooOld = !!support?.measured && support.unsupported.some(u => u.id === base)
  return { id: best.id, label: humanModelLabel(best.id), cliTooOld }
}

/**
 * Whether an agent-config `model` value pins a model of its own. `inherit`
 * resolves to the install default (and is reported as an explicit model by
 * the resolver), so it follows the default and never gets an upgrade hint.
 */
export function pinsOwnModel(rawModel: unknown): boolean {
  if (typeof rawModel !== 'string') return false
  const v = rawModel.trim()
  return v !== '' && v !== 'inherit'
}
