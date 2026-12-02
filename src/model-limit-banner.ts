// Per-model usage limit banners ("You've hit your Fable limit · resets 10pm").
//
// Why this exists: a Claude plan can run out of ONE model's own allowance while
// the plan-wide windows still read "allowed". Measured 2026-12-02 on a live
// install: an agent's pane showed "You've hit your Fable limit · resets 10pm",
// while the plan's live probe (unified 5h / 7d headers, asked with a Haiku
// request) answered 5h 14% / 7d 74%, status "allowed". The Settings -> Claude
// plans card therefore showed a healthy plan. The probe headers carry no
// per-model window, and the oauth/usage endpoint that used to return
// seven_day_opus answers 403 for a setup token, so the pane banner is the only
// per-model signal the dashboard can read.
//
// Neither existing pane matcher sees this wording: model-fallback's
// USAGE_LIMIT_RX knows "hit your session|usage limit", not "hit your <Model>
// limit", and scripts/limit-monitor.sh had no alternative for it either.
//
// Pure and dependency-free: the I/O lives in src/web/model-limit-watch.ts.

/** How many bottom pane lines count as the live region (same idea as model-fallback's banner region). */
export const MODEL_LIMIT_REGION_LINES = 15

// The banner opens its own line (after the glyphs Claude Code draws before an
// API-error reply) and either ends there or continues only with the
// "· resets ..." tail, so a sentence that merely quotes it mid-line does not
// match. The model name is one or two words (Fable, Opus, "Sonnet 5").
const MODEL_LIMIT_RX =
  /^[\s⎿●>⚠]*[Yy]ou(?:['’]ve| have) hit your ([A-Z][A-Za-z0-9.]*(?: [0-9][A-Za-z0-9.]*)?) limit[ \t]*(?:[·∙•][ \t]*resets?[ \t]+([^\n]*?))?[ \t]*$/

/** Words that make a generic, plan-wide banner, not a model's own limit. */
const NOT_A_MODEL = new Set(['session', 'usage', 'weekly', 'daily', 'monthly', 'plan', 'rate'])

export interface ModelLimitBanner {
  /** The model name as the banner prints it ("Fable"). */
  model: string
  /**
   * 'banner': the session's own limit line. 'subagent': a sub-agent of this session ran out, reported in the
   * parent session's task notification ("Agent terminated early due to an API error: You've hit your Fable
   * limit · resets 10pm (...) (error type rate_limit, HTTP 429, ..., model sent to the API: claude-fable-5-2)").
   * Measured 2026-12-02: an Opus agent's Fable sub-agent hit the limit this way at 16:58.
   */
  source?: 'banner' | 'subagent'
  /** The model id the API was asked for, when the line names it ("claude-fable-5-2"). */
  modelId?: string | null
  /** The reset tail verbatim ("10pm", "Dec 3, 6am (Europe/Budapest)"), or null. */
  resetsText: string | null
  /** The matched line, glyphs stripped. */
  line: string
}

// The "(error type rate_limit, HTTP 429, ...)" trailer some reports append; not part of the reset time.
const ERROR_TRAILER_RX = /[ \t]*\(error type [^)]*\)[ \t]*$/

// A sub-agent's limit in the parent session: the notification prefix, then the same wording. Searched in the
// live region joined into one line, because a long notification wraps over several pane lines.
const SUBAGENT_LIMIT_RX =
  /Agent terminated early due to an API error:\s*[Yy]ou(?:['’]ve| have) hit your ([A-Z][A-Za-z0-9.]*(?: [0-9][A-Za-z0-9.]*)?) limit(?:\s*[·∙•]\s*resets?\s+((?:[A-Za-z]{3}[a-z]*\.? \d{1,2},? )?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*\([A-Za-z_]+\/[A-Za-z_]+\))?))?(?:\s*\(error type ([^)]*)\))?/gi

export function parseModelLimitLine(line: string): ModelLimitBanner | null {
  line = line.replace(ERROR_TRAILER_RX, '')
  const m = MODEL_LIMIT_RX.exec(line)
  if (!m) return null
  if (NOT_A_MODEL.has(m[1].toLowerCase())) return null
  return {
    model: m[1],
    resetsText: m[2] ? m[2].trim() || null : null,
    line: line.replace(/^[\s⎿●>⚠]+/, '').trim(),
    source: 'banner',
  }
}

/** The newest sub-agent limit notification in a text (the live region joined into one line), or null. */
export function findSubagentLimit(text: string): ModelLimitBanner | null {
  let last: RegExpExecArray | null = null
  SUBAGENT_LIMIT_RX.lastIndex = 0
  for (let m = SUBAGENT_LIMIT_RX.exec(text); m; m = SUBAGENT_LIMIT_RX.exec(text)) last = m
  if (!last || NOT_A_MODEL.has(last[1].toLowerCase())) return null
  const idm = last[3] ? /model sent to the API:\s*([A-Za-z0-9.\-\[\]]+)/.exec(last[3]) : null
  const resets = last[2] ? last[2].trim() || null : null
  return {
    model: last[1],
    resetsText: resets,
    line: ("You've hit your " + last[1] + ' limit' + (resets ? ' · resets ' + resets : '')),
    source: 'subagent',
    modelId: idm ? idm[1] : null,
  }
}

/** The newest model-limit banner in the pane's live (bottom) region, or null. */
export function findModelLimitBanner(pane: string | null): ModelLimitBanner | null {
  if (!pane || !pane.trim()) return null
  const lines = pane.split('\n').slice(-MODEL_LIMIT_REGION_LINES)
  for (let i = lines.length - 1; i >= 0; i--) {
    const hit = parseModelLimitLine(lines[i])
    if (hit) return hit
  }
  // A wrapped sub-agent notification: join the region's lines (a wrap breaks inside words too, so no space).
  return findSubagentLimit(lines.map((l) => l.replace(/^\s+/, ' ')).join('').replace(/[ \t]+/g, ' '))
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
}

/**
 * Epoch ms of a reset tail, read in the server's local time zone, or null when
 * the tail cannot be read safely. Accepted: "10pm", "6:30am", "Dec 3, 6am",
 * each optionally followed by "(Zone/Name)". A named zone other than the
 * server's own is refused (null) rather than guessed. A bare time already past
 * today means tomorrow; a dated one in the past by more than a day means next year.
 */
export function resetsAtFrom(text: string | null, nowMs: number, localZone: string): number | null {
  if (!text) return null
  const zm = /\(([^)]+)\)\s*$/.exec(text)
  if (zm && zm[1].trim() !== localZone) return null
  const body = (zm ? text.slice(0, zm.index) : text).trim()
  const m = /^(?:([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(body)
  if (!m) return null
  let h = Number(m[3]) % 12
  if (m[5].toLowerCase() === 'pm') h += 12
  const min = m[4] ? Number(m[4]) : 0
  if (min > 59) return null
  const now = new Date(nowMs)
  if (m[1]) {
    const mon = MONTHS[m[1].toLowerCase()]
    if (mon === undefined) return null
    const d = new Date(now.getFullYear(), mon, Number(m[2]), h, min, 0, 0)
    if (d.getTime() < nowMs - 86_400_000) d.setFullYear(d.getFullYear() + 1)
    return d.getTime()
  }
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0, 0)
  if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1)
  return d.getTime()
}
