// Card ad771121: delivery priority on POST /api/messages. The order itself lives in the DB queries
// (src/delivery-order.ts); this module only reads the request field and applies the per-pair high budget.
// The sender's view of the queue is the existing `queue` answer (getRecipientQueueState, #1674).
// FEATURE 1A (bottom of the file) adds the opt-in inter-agent pair budget of the same route: its two
// settings and its one pure rule.
import { readEnvFile } from '../env.js'
import { logger } from '../logger.js'
import { countHighForPairSince } from '../db.js'

export type PriorityLevel = 'normal' | 'high'

/** Parse the optional `priority` field. ABSENT (undefined or null) means "normal": today's FIFO, which
 *  is what every existing caller gets. Only "normal" and "high" are accepted; anything else ("urgent",
 *  "HIGH", a number, an empty string) is an error the route answers with 400, never a silent normal. */
export function parsePriorityField(v: unknown): { ok: true; level: PriorityLevel } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, level: 'normal' }
  if (v === 'normal' || v === 'high') return { ok: true, level: v }
  return { ok: false, error: `invalid priority ${JSON.stringify(v)} -- use "high" or "normal"; absent means "normal" (FIFO)` }
}

// K3 (card decision): one sender gets at most this many HIGH rows accepted per rolling hour FOR ONE
// RECIPIENT; above it the row is accepted as NORMAL (never dropped) and the answer says downgraded: true.
// Keyed by the (sender, recipient) pair, since a priority reorders that recipient's queue: a sender
// that warns twenty recipients at once gets twenty high rows, one per queue.
// One effect reaches past that queue (card ad771121, the window finding, kept on purpose): the router's tick window
// (selectTickWindow) takes the recipients in the order of their first row in delivery order, so when
// more recipients wait than the window holds (MAX_MESSAGES_PER_TICK, 25), a recipient holding a high
// row enters the window first; if it would not have fit by age, the recipient that came last by age stays
// out in its place, for as long as that high row is pending. When the window holds every recipient, every
// recipient is in every window either way.
export const HIGH_PRIORITY_PER_HOUR_DEFAULT = 5

// The same lookup as batch-inject's rollout flags: the process environment first, then the .env file,
// read fresh on each call, so a changed value takes effect without a restart.
function envValue(key: string): string | undefined {
  const fromProcess = process.env[key]
  if (fromProcess !== undefined && fromProcess.trim() !== '') return fromProcess
  return readEnvFile([key])[key]
}

/** MESSAGE_HIGH_PRIORITY_PER_HOUR: a whole number >= 0 (0 downgrades every high). An unparsable value
 *  falls back to the default and says so in the log. */
export function highPriorityBudgetPerHour(raw: string | undefined = envValue('MESSAGE_HIGH_PRIORITY_PER_HOUR')): number {
  if (raw === undefined || raw.trim() === '') return HIGH_PRIORITY_PER_HOUR_DEFAULT
  const n = Number(raw.trim())
  if (Number.isInteger(n) && n >= 0) return n
  logger.warn({ value: raw }, `MESSAGE_HIGH_PRIORITY_PER_HOUR is not a whole number >= 0; using ${HIGH_PRIORITY_PER_HOUR_DEFAULT}`)
  return HIGH_PRIORITY_PER_HOUR_DEFAULT
}

/** The stored priority for a requested level: high only while the pair's accepted highs in the last
 *  hour are under the budget. Synchronous on purpose: the route calls it right before the insert with
 *  no await in between, so two requests of one pair cannot both slip under the budget. */
export function decidePriority(
  level: PriorityLevel,
  from: string,
  to: string,
  nowSec: number,
  budget: number = highPriorityBudgetPerHour(),
): { priority: 0 | 1; downgraded: boolean } {
  if (level !== 'high') return { priority: 0, downgraded: false }
  if (countHighForPairSince(from, to, nowSec - 3600) < budget) return { priority: 1, downgraded: false }
  return { priority: 0, downgraded: true }
}

// FEATURE 1A: an opt-in budget on the agent-to-agent message LOOP. Two agents that keep answering each
// other with no human in the conversation can hold a queue busy indefinitely, and every row of the pair
// is an ordinary, well-formed message that no per-row check can refuse. AGENT_PAIR_BUDGET=N caps what one
// unordered pair of DISTINCT local agents may add per window; the main agent is an ordinary member of a
// pair. Over the budget, POST /api/messages stores the row as failed with the held result instead of
// queueing it (routes/messages.ts) and tells the main agent once.
//
// The count is read from the stored rows by db.ts (countPairMessagesSinceHumanTurn), never kept here:
//   - counts: the pair's ordinary agent rows in BOTH directions, whatever their status, normal and HIGH
//     alike -- a delivered or failed row spent the budget as much as a pending one, and a held attempt
//     counts too while it is inside the window;
//   - never counts, never holds: an urgent row, a row of a ranked sender (delivery-order.ts: the system
//     and the owner's own channels), a slash-qualified (federated) id, a self-addressed row, and either
//     endpoint that is not a local agent (the voice mailbox, an external system);
//   - a HUMAN TURN: a row a human sender id writes to EITHER endpoint of the pair ends the episode. The
//     count starts over, and the next hold may notify again.
//
// Off by default, and OFF is the old route exactly: no history read, no transaction, no new field.
export const PAIR_BUDGET_WINDOW_HOURS_DEFAULT = 6

/** A whole number written in plain decimal digits (surrounding whitespace and leading zeroes allowed), or
 *  null. Deliberately stricter than Number(): this is a budget an operator types once, so '1e2', '0x10' and
 *  'Infinity' are typos, not notation. */
function parsePairBudgetNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const digits = raw.trim()
  if (!/^[0-9]+$/.test(digits)) return null
  const n = Number(digits)
  return Number.isSafeInteger(n) ? n : null
}

/** AGENT_PAIR_BUDGET: plain decimal digits naming a positive safe integer, the budget itself. Everything
 *  else is OFF: missing, empty, zero, a sign, a fraction, exponent or hex notation, an unsafe integer. The
 *  same lookup as the HIGH setting above (envValue), read fresh on every call. Silent where that one warns:
 *  it is read on every POST where the HIGH setting is read on high rows only, and an invalid limit leaves
 *  the bus exactly as it was. */
export function pairBudgetLimit(raw: string | undefined = envValue('AGENT_PAIR_BUDGET')): number {
  return parsePairBudgetNumber(raw) ?? 0
}

/** AGENT_PAIR_BUDGET_WINDOW_HOURS: the rolling window of the budget above, in whole hours. 6 when missing,
 *  empty or invalid -- zero included, there is no zero-hour window -- and also when the window could not be
 *  turned into whole seconds without losing precision. It does nothing while the limit is OFF. */
export function pairBudgetWindowHours(raw: string | undefined = envValue('AGENT_PAIR_BUDGET_WINDOW_HOURS')): number {
  const hours = parsePairBudgetNumber(raw)
  return hours !== null && hours > 0 && Number.isSafeInteger(hours * 3600) ? hours : PAIR_BUDGET_WINDOW_HOURS_DEFAULT
}

export interface PairBudgetInput {
  /** The resolved limit (pairBudgetLimit): 0, or anything that is not a positive safe integer, is OFF. */
  budget: number
  /** The stored sender id of the proposed row. */
  from: string
  /** The stored recipient id of the proposed row. */
  to: string
  /** The request may be an urgent row. */
  urgent: boolean
  /** rankedSenders() at call time: the exact stored ids that are never budgeted. */
  rankedSenderIds: readonly string[]
  /** Both ids are distinct, slash-free local agents (the route's known-agent check on each side). */
  localAgentPair: boolean
  /** The pair's countable rows already stored; the proposed one is not among them. */
  previousCount: number
  /** The pair's current episode (since its last human turn) already holds a held row. */
  heldInEpisode: boolean
}

export interface PairBudgetDecision {
  /** Over the budget: the caller stores the row failed with the held result instead of queueing it. */
  hold: boolean
  /** This is the pair's first hold since its last human turn: tell the main agent. */
  notify: boolean
  /** The pair's count with the proposed row when it is in scope; previousCount unchanged otherwise. */
  count: number
}

/** The pair budget as one pure rule -- no DB, no environment, no clock: the caller reads the history
 *  (countPairMessagesSinceHumanTurn) and the settings, and acts on the answer. An exempt or out-of-scope
 *  row is not decided at all: it neither consumes the budget nor can be held. `from === 'system'` is its
 *  own clause and not left to rankedSenderIds, so the in-process writer stays exempt under any list. */
export function decidePairBudget(input: PairBudgetInput): PairBudgetDecision {
  const { budget, from, to } = input
  if (!Number.isSafeInteger(budget) || budget <= 0
    || input.urgent === true
    || from === 'system'
    || input.rankedSenderIds.includes(from)
    || from.includes('/') || to.includes('/')
    || !input.localAgentPair
    || from === to) {
    return { hold: false, notify: false, count: input.previousCount }
  }
  const count = input.previousCount + 1
  const hold = count > budget
  return { hold, notify: hold && !input.heldInEpisode, count }
}
