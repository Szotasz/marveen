// OPSERVERTEXTEN1208 part 2 (Samu 92411 (A), 92468; Dani 92470): what the operator page may learn about a health
// row. The operator gets a closed code and params checked field by field against that code's schema; never the
// Hungarian sentence /status shows and never an exception's text. A fact that fails any check is not sent at all,
// and the page shows its own fixed line for that row.
import type { HealthFact } from './system-status.js'

type Rule = (v: unknown) => boolean

const re = (r: RegExp): Rule => (v) => typeof v === 'string' && v.length <= 64 && r.test(v)
const int = (max: number): Rule => (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max
const nullable = (r: Rule): Rule => (v) => v === null || r(v)
const oneOf = (...xs: string[]): Rule => (v) => typeof v === 'string' && xs.includes(v)
const listOf = (r: Rule, max: number): Rule => (v) => Array.isArray(v) && v.length <= max && v.every(r)
const bool: Rule = (v) => typeof v === 'boolean'
/** A finite, non-negative number up to max (not only whole: the DB size comes in 0.1 MB steps). */
const amount = (max: number): Rule => (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max

export const SEMVER_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z]{1,16}(?:\.[0-9A-Za-z]{1,16}){0,3})?$/
export const SHA_RE = /^[0-9a-f]{7,12}$/
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** A Claude model id or alias, an optional [..] context suffix: claude-opus-5-5, claude-haiku-4-5-20251001, opus[1m]. */
export const MODEL_RE = /^[a-z][a-z0-9-]{0,47}(?:\.[0-9]{1,3})?(?:\[[0-9a-z]{1,8}\])?$/

const semver = re(SEMVER_RE)
const sha = re(SHA_RE)
const date = re(DATE_RE)
const model = re(MODEL_RE)
/** A time, in ms since the epoch (up to the year 2286). */
const ms = int(1e13)
/** A span, in seconds (up to ~317 years). */
const seconds = int(1e10)
const count = int(1e9)
const bytes = int(2 ** 53 - 1)
const percent = int(100_000)

/** The longest fallback chain the operator learns about (the shown entries and the hidden count together). */
export const FALLBACK_CHAIN_MAX = 20

/** The run buckets the page names; any other outcome or status in the window drops the whole fact (Samu 92468 #2). */
export const RUN_BUCKETS = ['abandoned', 'interrupted', 'unauth', 'failed', 'done-unverified', 'quota', 'open', 'closed_no_outcome',
  'skipped', 'skipped-precheck', 'missed', 'error'] as const
/** The Telegram plugin patches, by their names in system-status.ts. */
export const PLUGIN_PATCH_NAMES = ['d4', 'fwd', 'evid', 'quote', 'silent', 'kbd', 'pairtext', 'invitetext', 'invis',
  'permapprovers', 'topics', 'react'] as const

/** Every code a collector may give, with the exact params it carries. */
export const HEALTH_FACT_SCHEMA: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  // MARVEEN
  version: { version: semver, commit: nullable(sha), date: nullable(date) },
  running_for: { seconds },
  session_missing: {},
  // measured_other: the provider answered with an id outside the model shape (a router or other provider id); it is
  // not sent, only that there was one (Dani 92524 (C)). Only with measured null, checked below.
  model: { measured: nullable(model), measured_other: bool, configured: model, source: oneOf('env', 'settings', 'default'), differs: bool },
  // chain: the entries in the model shape; hidden: how many were left out. Together at most FALLBACK_CHAIN_MAX.
  fallback: { enabled: bool, chain: listOf(model, FALLBACK_CHAIN_MAX), hidden: int(FALLBACK_CHAIN_MAX) },
  auth: { mode: oneOf('oauth_env', 'api_key_env', 'cli_login') },
  context: { tokens: nullable(count), gate: bool, threshold: nullable(count) },
  cache: { percent },
  cache_no_transcript: {},
  cache_no_usage: {},
  // KERET
  quota: { percent, resets_at: nullable(ms) },
  quota_window_missing: {},
  quota_window_expired: {},
  quota_missing: { reason: oneOf('no-file', 'no-rate-limits', 'unreadable') },
  quota_stale: { age_s: seconds },
  plan_unknown: {},
  // ÜTEMEZŐ
  runs_empty: {},
  runs: { done: count, lost: count, other: listOf(oneOf(...RUN_BUCKETS), RUN_BUCKETS.length), other_n: listOf(count, RUN_BUCKETS.length) },
  // CSATORNA
  traffic: { last_in: nullable(ms), last_out: nullable(ms) },
  patch_no_state: {},
  patch_no_root: {},
  patch_no_plugin: {},
  patch_ok: { versions: listOf(semver, 16) },
  patch_missing: { patches: listOf(oneOf(...PLUGIN_PATCH_NAMES), PLUGIN_PATCH_NAMES.length) },
  error_log_none: {},
  error_log_quiet: {},
  error_log_new: { at: ms },
  // RENDSZER
  claude_version: { version: semver },
  storage: { db_mb: nullable(amount(1e9)), store_bytes: nullable(bytes), free_bytes: bytes },
  // the projection's own: a collector that threw (Dani 92470; the text goes to the server log only)
  collect_failed: {},
}

/** The fact as the operator may see it: a known code, exactly its params, each passing its rule. Else undefined. */
export function operatorFact(f: HealthFact | undefined): HealthFact | undefined {
  if (!f || typeof f.code !== 'string' || !Object.hasOwn(HEALTH_FACT_SCHEMA, f.code)) return undefined
  const schema = HEALTH_FACT_SCHEMA[f.code]!
  const params = f.params ?? {}
  const keys = Object.keys(params)
  const want = Object.keys(schema)
  if (keys.length !== want.length || !want.every(k => Object.hasOwn(params, k))) return undefined
  for (const k of want) if (!schema[k]!(params[k])) return undefined
  if (f.code === 'runs' && (params.other as unknown[]).length !== (params.other_n as unknown[]).length) return undefined
  if (f.code === 'model' && params.measured_other === true && params.measured !== null) return undefined
  if (f.code === 'fallback' && (params.chain as unknown[]).length + (params.hidden as number) > FALLBACK_CHAIN_MAX) return undefined
  const out: Record<string, unknown> = {}
  for (const k of want) out[k] = Array.isArray(params[k]) ? [...(params[k] as unknown[])] : params[k]
  return want.length ? { code: f.code, params: out as HealthFact['params'] } : { code: f.code }
}
