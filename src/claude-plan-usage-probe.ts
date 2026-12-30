// Live per-plan usage probe (Settings -> Claude plans, "Check now").
//
// Why a probe at all: the rotation heartbeat (claude-plan-rotate-heartbeat.ts)
// only ever observes the plan an agent is CURRENTLY on, via usage-collect.py.
// An idle plan's "last known %" is therefore frozen at whatever it was when it
// was last active -- possibly days ago -- and estimateWindowFree() has to guess
// from that. A token-mode plan's raw CLAUDE_CODE_OAUTH_TOKEN is in the vault,
// so its live state can be read directly: one minimal Messages API call
// returns the account's unified rate-limit headers.
//
// MEASURED 2026-09-24 against real tokens: a POST /v1/messages with
// `Authorization: Bearer <oauth token>` + `anthropic-beta: oauth-2025-04-20`
// answers with
//   anthropic-ratelimit-unified-status              allowed | ...
//   anthropic-ratelimit-unified-5h-utilization      "0.35"   (0..1 fraction)
//   anthropic-ratelimit-unified-5h-reset            unix seconds
//   anthropic-ratelimit-unified-5h-status
//   anthropic-ratelimit-unified-7d-utilization / -reset / -status
//   anthropic-ratelimit-unified-representative-claim
// An exhausted key answers with an error (HTTP 429); its headers are parsed
// too when present, because "this key is at 100% until X" is exactly the
// state the operator wants to see.
//
// Token hygiene: the token only ever travels in the outgoing request's
// Authorization header. It is never part of a returned value, an error
// message, or a log line -- every error below is a fixed string plus an HTTP
// status, and a caught fetch exception's own message is deliberately dropped
// (not inspected, not forwarded).
//
// Split in two like quota-snapshot.ts: a pure header parser (unit-tested with
// plain header maps) and a thin IO function with an injectable fetch.
import type { ClaudePlan } from './web/claude-plans.js'
import type { ClaudePlansState, ObservedPlanState } from './web/claude-plans-state.js'
import type { ObservedWindow } from './claude-plan-rotation.js'
import type { ActiveReading } from './claude-plan-rotate-heartbeat.js'

export interface UsageWindow {
  /** 0..100 (the header's 0..1 fraction x 100), same unit as ObservedPlanWindow. */
  usedPercent: number
  /** Unix epoch SECONDS. */
  resetsAt: number
  /** Per-window status header verbatim (e.g. "allowed", "rejected"), or null. */
  status: string | null
}

export interface PlanUsage {
  fiveHour: UsageWindow | null
  sevenDay: UsageWindow | null
  /** anthropic-ratelimit-unified-status verbatim, or null when absent. */
  overallStatus: string | null
  representativeClaim: string | null
}

/** Anything with a case-insensitive `get` -- the fetch Headers object, or a
 *  test's plain Map wrapper. */
export interface HeaderLookup {
  get(name: string): string | null
}

const H = 'anthropic-ratelimit-unified-'

function finiteNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function nonEmpty(raw: string | null): string | null {
  return raw !== null && raw.trim() !== '' ? raw.trim() : null
}

function parseWindow(headers: HeaderLookup, key: '5h' | '7d'): UsageWindow | null {
  const utilization = finiteNumber(headers.get(`${H}${key}-utilization`))
  const resetsAt = finiteNumber(headers.get(`${H}${key}-reset`))
  // Both are required: a percentage without its reset boundary cannot feed
  // estimateWindowFree() (it would never "expire"), and a reset without a
  // percentage says nothing about headroom.
  if (utilization === null || resetsAt === null) return null
  return {
    // Rounded to 0.01 to shed float noise (0.35 * 100 = 35.00000000000001).
    usedPercent: Math.round(utilization * 100 * 100) / 100,
    resetsAt: Math.floor(resetsAt),
    status: nonEmpty(headers.get(`${H}${key}-status`)),
  }
}

/**
 * Pure: unified rate-limit headers -> PlanUsage, or null when the response
 * carries none of them (an API-key account, a proxy that strips them, a
 * non-Anthropic error page) -- "no data" must never read as "0% used".
 */
export function parseUnifiedRateLimitHeaders(headers: HeaderLookup): PlanUsage | null {
  const fiveHour = parseWindow(headers, '5h')
  const sevenDay = parseWindow(headers, '7d')
  const overallStatus = nonEmpty(headers.get(`${H}status`))
  if (!fiveHour && !sevenDay && overallStatus === null) return null
  return {
    fiveHour,
    sevenDay,
    overallStatus,
    representativeClaim: nonEmpty(headers.get(`${H}representative-claim`)),
  }
}

export type ProbeErrorKind =
  | 'invalid_token' // 401
  | 'rate_limited' // 429 -- `usage` is still filled when headers were present
  | 'network' // fetch threw, or the timeout fired
  | 'http_error' // any other non-2xx
  | 'no_usage_headers' // 2xx but no unified headers at all

export type ProbeResult =
  | { ok: true; httpStatus: number; usage: PlanUsage }
  | { ok: false; error: ProbeErrorKind; message: string; httpStatus?: number; usage?: PlanUsage; retryAfterSec?: number }

/**
 * PLANROTATEDEADLOCK1115 P4: a 429's `retry-after`, in whole seconds from `nowMs`: delta-seconds or an HTTP date.
 * null when absent or unreadable.
 */
export function parseRetryAfter(raw: string | null, nowMs: number): number | null {
  if (raw === null || raw.trim() === '') return null
  const t = raw.trim()
  if (/^\d+$/.test(t)) return Number(t)
  const at = Date.parse(t)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.round((at - nowMs) / 1000))
}

export const PROBE_URL = 'https://api.anthropic.com/v1/messages'
export const PROBE_MODEL = 'claude-haiku-4-5'
export const PROBE_TIMEOUT_MS = 15_000

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/**
 * One minimal Messages API call with `token`, returning the parsed usage or a
 * typed error. Never throws. Never puts the token in the result.
 */
export async function probePlanUsage(
  token: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? PROBE_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetchImpl(PROBE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: PROBE_MODEL,
        max_tokens: 5,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: controller.signal,
    })
  } catch {
    // The exception's own message is dropped on purpose: nothing about it is
    // needed to act, and forwarding third-party error text is how secrets
    // leak into logs.
    return {
      ok: false,
      error: 'network',
      message: controller.signal.aborted ? 'Probe timed out' : 'Network error while probing',
    }
  } finally {
    clearTimeout(timer)
  }

  // The body (a 5-token reply, or an error JSON) is not needed; release the
  // connection without reading it.
  try { await res.body?.cancel() } catch { /* already consumed/closed */ }

  const usage = parseUnifiedRateLimitHeaders(res.headers)
  const httpStatus = res.status

  if (httpStatus === 401) {
    return { ok: false, error: 'invalid_token', message: 'Token rejected (401)', httpStatus }
  }
  if (httpStatus === 429) {
    const retryAfterSec = parseRetryAfter(res.headers.get('retry-after'), Date.now())
    return {
      ok: false,
      error: 'rate_limited',
      message: 'Plan is rate limited (429)',
      httpStatus,
      ...(usage ? { usage } : {}),
      ...(retryAfterSec !== null ? { retryAfterSec } : {}),
    }
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    return {
      ok: false,
      error: 'http_error',
      message: `Unexpected HTTP ${httpStatus}`,
      httpStatus,
      ...(usage ? { usage } : {}),
    }
  }
  if (!usage) {
    return { ok: false, error: 'no_usage_headers', message: 'Response carried no rate-limit headers', httpStatus }
  }
  return { ok: true, httpStatus, usage }
}

/** The usage a probe result carries, if any (success, or a 429 with headers). */
export function usageFromProbe(result: ProbeResult): PlanUsage | null {
  return result.ok ? result.usage : (result.usage ?? null)
}

export const PROBE_SOURCE = 'probe'

/** PLANROTATEDEADLOCK1115 P4: a header-less 429 whose retry-after is longer than this is a spent quota, not a burst. */
export const RATE_LIMIT_EXHAUSTED_RETRY_AFTER_SEC = 300

/** P4: the previous header-less 429 counts toward "twice in a row" only when it is at most this old (Samu, #2821). */
export const HEADERLESS_429_FRESH_MS = 30 * 60_000

/** P4: a retry-after longer than the weekly window parks a plan no further than the weekly window (Dani N2, #2821). */
export const RETRY_AFTER_CAP_SEC = 7 * 24 * 3600

/**
 * PLANROTATEDEADLOCK1115 P4 (Samu 79317): the reading for an active-plan probe that answered 429 without a
 * 5h window. Measured on the chain: such a 429 used to read as "no data"
 * and the decision stayed silent on exactly the exhausted plan.
 * - unified headers present and any window or the overall status "rejected": exhausted;
 * - no unified headers: exhausted when retry-after > 300 s, or when the previous probe of this plan, at most
 *   HEADERLESS_429_FRESH_MS ago, was a header-less 429 too (a burst limit clears within a tick); otherwise null.
 * Exhausted = a 5h window at 100% "rejected" until the weekly reset (when known) or retry-after (else an hour).
 * retry-after is capped at RETRY_AFTER_CAP_SEC.
 */
export function exhaustedReadingFrom429(input: {
  usage: { fiveHour: unknown; sevenDay: { usedPercent: number; resetsAt: number; status: string | null } | null; overallStatus: string | null } | null
  retryAfterSec?: number
  previous?: { at?: number; error?: string; headerless?: boolean }
  nowMs: number
  source: string
  /** How old `previous` may be to count as "in a row". */
  freshMs?: number
}): (ActiveReading & { fiveHour: ObservedWindow }) | null {
  const { usage, previous, nowMs, source } = input
  const retryAfterSec = input.retryAfterSec === undefined ? undefined : Math.min(input.retryAfterSec, RETRY_AFTER_CAP_SEC)
  const nowSec = Math.floor(nowMs / 1000)
  if (usage) {
    const rejected = usage.overallStatus === 'rejected' || usage.sevenDay?.status === 'rejected'
    if (!rejected) return null
    const resetsAt = usage.sevenDay?.status === 'rejected' ? usage.sevenDay.resetsAt : nowSec + (retryAfterSec ?? 3600)
    return {
      source,
      fiveHour: { usedPercent: 100, resetsAt, status: 'rejected' },
      ...(usage.sevenDay ? { sevenDay: { usedPercent: usage.sevenDay.usedPercent, resetsAt: usage.sevenDay.resetsAt, ...(usage.sevenDay.status ? { status: usage.sevenDay.status } : {}) } } : {}),
    }
  }
  const longWait = (retryAfterSec ?? 0) > RATE_LIMIT_EXHAUSTED_RETRY_AFTER_SEC
  const twice = previous?.error === 'rate_limited' && previous.headerless === true
    && typeof previous.at === 'number' && nowMs - previous.at <= (input.freshMs ?? HEADERLESS_429_FRESH_MS)
  if (!longWait && !twice) return null
  return { source, fiveHour: { usedPercent: 100, resetsAt: nowSec + (longWait ? retryAfterSec! : 3600), status: 'rejected' } }
}

/**
 * Pure: turn a probe result into the ObservedPlanState to store for that plan.
 *
 * - With usage: a fresh observation (windows from the headers), lastProbe ok
 *   or rate_limited.
 * - Without usage (401, network, ...): the PREVIOUS observation's windows are
 *   kept untouched -- a failed check is not evidence the quota changed -- and
 *   only `lastProbe` records the failure, so the dashboard can say "token
 *   rejected" and the throttle still counts the attempt.
 * - A 429 without a 5h window that the active plan's rule reads as exhausted
 *   sets `exhaustedUntil` (QUOTATARGET429X1223), with CANDIDATE_429_FRESH_MS
 *   for "in a row". On an idle plan only a successful answer clears it; the
 *   active plan's entry is rebuilt by decideAndRecord on every tick, without it.
 *
 * `previousProbe`: the plan's last probe from before this tick, where another
 * agent on the same plan may have recorded its own in between; null = none.
 */
export function observationFromProbe(
  result: ProbeResult,
  previous: ObservedPlanState | undefined,
  nowMs: number,
  previousProbe: ObservedPlanState['lastProbe'] | null = previous?.lastProbe,
): ObservedPlanState {
  const usage = usageFromProbe(result)
  const spent = !result.ok && result.error === 'rate_limited' && !usage?.fiveHour
    ? exhaustedReadingFrom429({ usage, retryAfterSec: result.retryAfterSec, previous: previousProbe ?? undefined, nowMs, source: PROBE_SOURCE, freshMs: CANDIDATE_429_FRESH_MS })
    : null
  const exhaustedUntil = Math.max(spent?.fiveHour.resetsAt ?? 0, result.ok ? 0 : previous?.exhaustedUntil ?? 0)
  const lastProbe = {
    at: nowMs,
    ok: result.ok,
    ...(result.ok ? {} : { error: result.error }),
    ...(result.ok || result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
    // PLANROTATEDEADLOCK1115 P4: a 429 that carried no unified headers, so the next tick can tell "twice in a row".
    ...(!result.ok && result.error === 'rate_limited' && !usage ? { headerless: true } : {}),
  }
  if (!usage) {
    return {
      observedAt: previous?.observedAt ?? 0,
      source: previous?.source ?? PROBE_SOURCE,
      windows: previous?.windows ?? {},
      ...(previous?.overallStatus ? { overallStatus: previous.overallStatus } : {}),
      ...(exhaustedUntil ? { exhaustedUntil } : {}),
      lastProbe,
    }
  }
  const windows: ObservedPlanState['windows'] = {}
  if (usage.fiveHour) {
    windows.five_hour = {
      usedPercent: usage.fiveHour.usedPercent,
      resetsAt: usage.fiveHour.resetsAt,
      ...(usage.fiveHour.status ? { status: usage.fiveHour.status } : {}),
    }
  }
  if (usage.sevenDay) {
    windows.seven_day = {
      usedPercent: usage.sevenDay.usedPercent,
      resetsAt: usage.sevenDay.resetsAt,
      ...(usage.sevenDay.status ? { status: usage.sevenDay.status } : {}),
    }
  }
  return {
    observedAt: nowMs,
    source: PROBE_SOURCE,
    windows,
    ...(usage.overallStatus ? { overallStatus: usage.overallStatus } : {}),
    ...(exhaustedUntil ? { exhaustedUntil } : {}),
    lastProbe,
  }
}

/** Minimum gap between two background probes of the same plan. */
export const PROBE_MIN_INTERVAL_MS = 30 * 60_000

/** "Twice in a row" for a rotation candidate: an idle plan is probed at most once per PROBE_MIN_INTERVAL_MS, so with the
 *  active plan's HEADERLESS_429_FRESH_MS its two 429s would never be in a row. */
export const CANDIDATE_429_FRESH_MS = 2 * PROBE_MIN_INTERVAL_MS

/** Most recent time anything (heartbeat observation or probe attempt) looked
 *  at this plan, epoch ms; 0 when never. */
export function lastCheckedAt(observed: ObservedPlanState | undefined): number {
  if (!observed) return 0
  return Math.max(observed.observedAt || 0, observed.lastProbe?.at || 0)
}

/**
 * Pure: which plans the background refresh should probe this tick.
 *
 * - Fewer than 2 plans: none. A single-plan install has nothing to rotate to,
 *   so it gets exactly zero new network calls from this (design 6.2).
 * - Only token-mode plans: a configDir plan has no token this code may read.
 * - Never the plan `activeAgentId` is currently on: the heartbeat already
 *   observes that one through usage-collect.py every tick.
 * - Throttled: skipped while its last check (success OR failure) is younger
 *   than `minIntervalMs`, so an invalid token is not retried every tick.
 */
export function selectPlansToProbe(input: {
  plans: ClaudePlan[]
  state: ClaudePlansState
  activeAgentId: string
  nowMs: number
  minIntervalMs?: number
  /** SUBPLANTOKEN1110: plans a sub-agent runs on are not idle: a probe would spend that agent's quota for a
   *  rotation decision that may not pick them anyway (decideAndRecord's reservedPlanIds). */
  reservedPlanIds?: ReadonlySet<string>
}): ClaudePlan[] {
  const { plans, state, activeAgentId, nowMs } = input
  const reserved = input.reservedPlanIds ?? new Set<string>()
  const minIntervalMs = input.minIntervalMs ?? PROBE_MIN_INTERVAL_MS
  if (plans.length < 2) return []
  const activePlanId = state.activePlanByAgent[activeAgentId]
  return plans.filter((p) => {
    if (!p.tokenSecretId) return false
    if (p.id === activePlanId) return false
    if (reserved.has(p.id)) return false
    return nowMs - lastCheckedAt(state.plans[p.id]) >= minIntervalMs
  })
}
