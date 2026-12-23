import { claudeSupportForCli } from '../claude-cli-support.js'
import { isValidModelId } from '../model-id.js'
import { claudeFamilyVersion, newestClaudeModel, type ClaudeFamily } from './claude-models.js'

// MODELLATEST1223: "always the newest Sonnet / Opus" as an agent's model. agent-config.json keeps the choice in `model`
// ("latest:sonnet") and, beside it, `latestModel`: the concrete model the last start settled on. Every reader gets the
// recorded model, so a newer one never changes what is said (context window, limits, cards) about a session that runs
// the old one; only a start moves it (settleLatestModel). Pure: the reads and writes live in agent-config.ts.

const FAMILIES = { 'latest:opus': 'opus', 'latest:sonnet': 'sonnet' } as const satisfies Record<string, ClaudeFamily>
export type LatestModelChoice = keyof typeof FAMILIES

export interface LatestModelRecord {
  choice: LatestModelChoice
  model: string
  /** The model before the last switch, until the owner was told about it. */
  switchedFrom?: string
  /** The usage-limit fallback the agent runs on for now, since when (epoch ms); for a weekly limit until when, and on
   *  which plan (agentPlanKey): `until` counts only while the agent is on that plan. */
  fallback?: { model: string; at: number; until?: number; plan?: string }
}

export function isLatestModelChoice(raw: unknown): raw is LatestModelChoice {
  return typeof raw === 'string' && Object.hasOwn(FAMILIES, raw)
}

/** The choice of an agent config, or null when it names a model of its own (or none). */
export function latestModelChoice(config: { model?: unknown }): LatestModelChoice | null {
  const raw = typeof config?.model === 'string' ? config.model.trim() : ''
  return isLatestModelChoice(raw) ? raw : null
}

export function newestForChoice(choice: LatestModelChoice, cliVersion: string | null): string {
  return newestClaudeModel(FAMILIES[choice], claudeSupportForCli(cliVersion))
}

const modelOrUndefined = (v: unknown): string | undefined => (typeof v === 'string' && isValidModelId(v) ? v : undefined)

/** The record of the current choice; one left from another choice, or a damaged one, is null. */
export function readLatestModelRecord(config: { model?: unknown; latestModel?: unknown }): LatestModelRecord | null {
  const choice = latestModelChoice(config)
  const rec = config?.latestModel as Record<string, unknown> | null | undefined
  if (!choice || !rec || typeof rec !== 'object' || rec.choice !== choice) return null
  const model = modelOrUndefined(rec.model)
  if (!model) return null
  const out: LatestModelRecord = { choice, model }
  const from = modelOrUndefined(rec.switchedFrom)
  if (from) out.switchedFrom = from
  const fb = rec.fallback as { model?: unknown; at?: unknown; until?: unknown; plan?: unknown } | null | undefined
  const fbModel = modelOrUndefined(fb?.model)
  if (fbModel && typeof fb?.at === 'number' && Number.isFinite(fb.at)) {
    out.fallback = { model: fbModel, at: fb.at }
    // A weekly limit ends within a week: a damaged time further off must not keep the agent down for good (Dani, #3877).
    if (typeof fb.until === 'number' && fb.until <= fb.at + 7 * 86_400_000 && typeof fb.plan === 'string') Object.assign(out.fallback, { until: fb.until, plan: fb.plan })
  }
  return out
}

export interface SettleOpts {
  cliVersion: string | null
  now: number
  /** The model fallback's revert window: a start past it (and past the fallback's `until`) leaves the fallback. */
  revertAfterMs: number
  /** The plan the agent is on now (agentPlanKey); read only for a fallback with an `until`. */
  plan?: () => string | null
  /** Whether that plan's measured week is spent (weeklyMeasuredSpent); read only on the fallback's own plan. */
  spent?: (plan: string) => boolean
}

/**
 * The time a fallback's weekly limit holds it until: null without one, once the agent is on another plan, or while that
 * plan's measured week is not spent. Asked at every use, not at the downgrade: the last measurement then may be from before
 * the limit.
 */
export function fallbackHoldUntil(
  hold: { until?: number; plan?: string } | undefined, plan: () => string | null, spent: (plan: string) => boolean,
): number | null {
  return hold?.until !== undefined && hold.plan !== undefined && hold.plan === plan() && spent(hold.plan) ? hold.until : null
}

/** The record a start runs on. An unmeasured CLI keeps the recorded model, which is known to start. */
export function settleLatestModel(choice: LatestModelChoice, rec: LatestModelRecord | null, opts: SettleOpts): LatestModelRecord {
  if (rec?.fallback && opts.now < Math.max(rec.fallback.at + opts.revertAfterMs, fallbackHoldUntil(rec.fallback, opts.plan ?? (() => null), opts.spent ?? (() => false)) ?? 0)) return rec
  const model = rec && opts.cliVersion === null ? rec.model : newestForChoice(choice, opts.cliVersion)
  const from = rec && rec.model !== model ? rec.switchedFrom ?? rec.model : rec?.switchedFrom
  return from && from !== model ? { choice, model, switchedFrom: from } : { choice, model }
}

/** "mindig a legújabb Sonnet" for a text a person (or the agent itself) reads; null for a concrete model. */
export function latestModelText(raw: string, lang: 'hu' | 'en'): string | null {
  if (!isLatestModelChoice(raw)) return null
  const family = claudeFamilyVersion(newestForChoice(raw, null))!.family
  const name = family.charAt(0).toUpperCase() + family.slice(1)
  return lang === 'en' ? `always the newest ${name}` : `mindig a legújabb ${name}`
}
