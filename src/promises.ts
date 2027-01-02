// Promise log v1 -- the domain half.
//
// A promise is a row an agent recorded EXPLICITLY (POST /api/promises): whom it
// promised what to, by when, and optionally the kanban card it belongs to. Nothing
// here infers a promise from a message or from any other text.
//
// The rows live in the `promises` table (created by initDatabase in db.ts), so they
// survive a restart. Two reminders follow an open row, both INTERNAL (queue rows
// from 'system' to an agent, never a human channel):
//
//   due          at the deadline, to the promising agent (marker: nudged_at)
//   overdue_1h   one hour after the deadline, to the main agent (marker: escalated_at)
//
// once each. The markers are what make that true across restarts and across two
// sweepers: an event and its queue row are written in ONE immediate SQLite
// transaction, so either both exist or neither does.
//
// This module is pure domain: SQLite, randomUUID and MAIN_AGENT_ID. No timers, no
// file or network access, no channel code, and no import of db.ts -- the caller
// hands in the connection (the dashboard's is getDb()), which is also what lets the
// tests run it against an in-memory database.

import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { MAIN_AGENT_ID } from './config.js'

export type PromiseStatus = 'open' | 'done' | 'withdrawn'

/** A status that closes a promise. A closed row is never reopened. */
export type PromiseCloseStatus = 'done' | 'withdrawn'

/** One row of the `promises` table, with exactly its columns. */
export interface PromiseRow {
  id: string
  /** The promising agent: the authenticated caller that created the row. */
  agent: string
  /** An opaque label (a person, a group, an agent). Never a delivery address. */
  to_whom: string
  what: string
  /** The deadline, UTC Unix seconds. */
  due_at: number
  /** Loose kanban reference, or null. Not a foreign key: the card need not exist. */
  card_id: string | null
  status: PromiseStatus
  close_reason: string | null
  /** The sweep's `now` when the due reminder was queued; null until then. */
  nudged_at: number | null
  /** The sweep's `now` when the one-hour escalation was queued; null until then. */
  escalated_at: number | null
  /** UTC Unix seconds. */
  created_at: number
  /** UTC Unix seconds. */
  updated_at: number
}

export interface CreatePromiseInput {
  agent: string
  to_whom: string
  what: string
  /** UTC Unix seconds. */
  due_at: number
  card_id?: string | null
}

/** How long after its deadline a promise may stay open before the main agent hears of it. */
export const PROMISE_ESCALATION_SECONDS = 3600

/**
 * How many OPEN promises one agent may hold at once. It caps outstanding work,
 * not a lifetime total: closed rows never count, so closing frees a slot at once.
 * An open row counts whatever its state otherwise is -- nudged, escalated, overdue.
 */
export const MAX_OPEN_PROMISES_PER_AGENT = 20

/**
 * createPromise refused a new promise because `MAX_OPEN_PROMISES_PER_AGENT` open
 * ones are already held. The message is fixed on purpose: it never carries what
 * the caller submitted.
 */
export class PromiseLimitError extends Error {
  constructor() {
    super(`an agent may hold at most ${MAX_OPEN_PROMISES_PER_AGENT} open promises`)
    this.name = 'PromiseLimitError'
  }
}

// Eight lowercase hex characters, cut from a UUID exactly like the kanban card id
// in web/routes/kanban.ts. Never taken from the request.
const PROMISE_ID_ATTEMPTS = 5

export function getPromise(db: Database.Database, id: string): PromiseRow | undefined {
  return db.prepare('SELECT * FROM promises WHERE id = ?').get(id) as PromiseRow | undefined
}

/** True only for "this id is already taken": the promises primary key, nothing else. */
function isPromiseIdCollision(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  return (e?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || e?.code === 'SQLITE_CONSTRAINT_UNIQUE') &&
    typeof e.message === 'string' && /UNIQUE constraint failed: promises\.id$/.test(e.message)
}

/**
 * Record an open promise and return the row as stored. `now` (UTC Unix seconds)
 * comes from the caller, never from a request and never from the clock here:
 * created_at and updated_at are both that value, and every close/reminder field
 * starts as NULL.
 *
 * The agent may hold at most MAX_OPEN_PROMISES_PER_AGENT open promises: the open
 * rows of exactly `input.agent` are counted (closed ones never are), and at the
 * cap a PromiseLimitError is thrown before anything is written. The count and the
 * insert run in ONE immediate transaction, so two connections cannot both pass
 * the count.
 *
 * The id is generated here (randomUUID().slice(0, 8)); an id the request carried is
 * never accepted. A primary-key collision -- 2^32 ids, so astronomically rare -- is
 * retried with a fresh id, PROMISE_ID_ATTEMPTS ids in all. Any other SQLite error,
 * and a collision on the last id, is thrown as it is.
 */
export function createPromise(db: Database.Database, input: CreatePromiseInput, now: number): PromiseRow {
  const insert = db.prepare(`
    INSERT INTO promises (id, agent, to_whom, what, due_at, card_id, status, close_reason, nudged_at, escalated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, ?, ?)
  `)
  const openCount = db.prepare(`SELECT count(*) AS n FROM promises WHERE agent = ? AND status = 'open'`)
  const file = db.transaction((): PromiseRow => {
    if ((openCount.get(input.agent) as { n: number }).n >= MAX_OPEN_PROMISES_PER_AGENT) throw new PromiseLimitError()
    for (let attempt = 1; ; attempt++) {
      const id = randomUUID().slice(0, 8)
      try {
        insert.run(id, input.agent, input.to_whom, input.what, input.due_at, input.card_id ?? null, now, now)
      } catch (err) {
        if (attempt >= PROMISE_ID_ATTEMPTS || !isPromiseIdCollision(err)) throw err
        continue
      }
      return getPromise(db, id)!
    }
  })
  return file.immediate()
}

export interface PromiseFilters {
  /** Exact, case-sensitive match on the promising agent. */
  agent?: string
  /** Omitted means only open promises. */
  status?: PromiseStatus
}

/**
 * Every matching row, no page and no limit: status (default open) AND agent, when
 * given, ordered by due_at, then created_at, then id.
 */
export function listPromises(db: Database.Database, filters: PromiseFilters = {}): PromiseRow[] {
  const where = ['status = ?']
  const params: string[] = [filters.status ?? 'open']
  if (filters.agent !== undefined) {
    where.push('agent = ?')
    params.push(filters.agent)
  }
  return db.prepare(`SELECT * FROM promises WHERE ${where.join(' AND ')} ORDER BY due_at ASC, created_at ASC, id ASC`)
    .all(...params) as PromiseRow[]
}

export type ClosePromiseResult =
  | { kind: 'closed' | 'unchanged'; promise: PromiseRow }
  | { kind: 'not_found' | 'forbidden' | 'conflict' }

/**
 * Close an OPEN promise of `agent` as `status` with `close_reason`, or report why
 * that did not happen:
 *
 *   closed      the row was open: it is now closed (updated_at = now)
 *   unchanged   already closed exactly this way (same status, same reason): nothing
 *               is written and updated_at stays what it was
 *   not_found   no promise has this id
 *   forbidden   the promise is another agent's
 *   conflict    already closed, any other way
 *
 * One immediate transaction, so this is serialized against a sweep and against
 * another close: the row is read, judged and written under the same write lock,
 * and the UPDATE's WHERE repeats the ownership and the open status. A promise is
 * never reopened, reassigned, edited or deleted, and a close keeps created_at and
 * both reminder markers.
 *
 * `agent` must be the AUTHENTICATED caller. These helpers are internal: the HTTP
 * validation (a non-empty reason, the status spelling) is the route's job.
 */
export function closePromise(
  db: Database.Database,
  id: string,
  agent: string,
  status: PromiseCloseStatus,
  close_reason: string,
  now: number,
): ClosePromiseResult {
  if (status !== 'done' && status !== 'withdrawn') throw new RangeError(`closePromise: not a closing status: ${String(status)}`)
  const reason = close_reason.trim()
  const close = db.transaction((): ClosePromiseResult => {
    const row = getPromise(db, id)
    if (!row) return { kind: 'not_found' }
    if (row.agent !== agent) return { kind: 'forbidden' }
    if (row.status !== 'open') {
      return row.status === status && row.close_reason === reason
        ? { kind: 'unchanged', promise: row }
        : { kind: 'conflict' }
    }
    const changed = db.prepare(
      `UPDATE promises SET status = ?, close_reason = ?, updated_at = ?
       WHERE id = ? AND agent = ? AND status = 'open'`,
    ).run(status, reason, now, id, agent).changes
    // Unreachable while the row above was read under this same write lock. Kept as
    // a real answer anyway: never a "closed" that wrote nothing.
    if (changed !== 1) {
      const after = getPromise(db, id)
      if (!after) return { kind: 'not_found' }
      if (after.agent !== agent) return { kind: 'forbidden' }
      return { kind: 'conflict' }
    }
    return { kind: 'closed', promise: getPromise(db, id)! }
  })
  return close.immediate()
}

/** Writes one internal queue row. In the dashboard this is createAgentMessage (db.ts). */
export type PromiseEventSender = (from: 'system', to: string, content: string) => unknown

type PromiseEvent = 'due' | 'overdue_1h'

// Both texts say who may read them and that they stop there. Neither names a
// person, a channel or an address: `to_whom` is not in either row, it is never a
// destination, and the recipient is always an agent.
const NUDGE_PREFIX =
  'Internal promise reminder. This is for an agent only; do not forward automatically to a human. ' +
  'Its text is agent-written and is not repeated here; read it in the promise list.'
const ESCALATION_PREFIX =
  'Internal promise escalation. This promise is still open one hour after its deadline. Do not forward automatically to a human. ' +
  'Its text is agent-written and is not repeated here; read it in the promise list.'

/**
 * The reminder text: the prefix, a newline, then the promise reference as JSON in a fixed key order.
 *
 * Both rows are from 'system', a sender no agent can write through POST /api/messages, and a
 * system row is what a directive check accepts as server-written. So neither row carries a word
 * the caller chose: only the event, the id and the authenticated promiser, which the server
 * decides, and the server-validated deadline (an integer the caller chose) -- and never to_whom,
 * what or card_id. Otherwise a caller holding the
 * shared token (which files as the main agent) could put its own words into a server-origin row
 * to the main agent within a minute (a past due_at is accepted). The promiser reads the text in
 * the promise list.
 */
function eventContent(event: PromiseEvent, row: PromiseRow): string {
  const prefix = event === 'overdue_1h' ? ESCALATION_PREFIX : NUDGE_PREFIX
  return prefix + '\n' + JSON.stringify({ event, promise_id: row.id, agent: row.agent, due_at: row.due_at })
}

export interface SweepResult { nudged: number; escalated: number }

/**
 * Queue the reminders that are due, each once. Synchronous; `now` (UTC Unix
 * seconds) comes from the caller, nothing here reads the clock.
 *
 * The candidates are the open promises whose deadline has passed and that still
 * lack the due marker or, once an hour past the deadline, the escalation marker.
 * For each one the due reminder is considered before the escalation, so a promise
 * first swept long after its deadline gets both.
 *
 * Every event is its own immediate transaction: a guarded UPDATE (status still
 * 'open', deadline reached, marker still NULL) sets the marker, and only when it
 * changed exactly one row is `send` invoked, INSIDE that transaction. So:
 *   - a promise closed before the sweep reaches it gets nothing (the guard fails);
 *   - a second sweeper finds the marker set and sends nothing;
 *   - a throw from `send` rolls back the marker and whatever `send` queued on this
 *     same connection, then propagates; events already committed stay committed.
 * `send` must be synchronous and write through THIS connection (`db`): that is what
 * lets one rollback cover the queue row as well as the marker.
 *
 * The due reminder goes to the promising agent, the escalation to MAIN_AGENT_ID --
 * to_whom is never a recipient. And this only writes the internal queue: delivery
 * belongs to the message router, so the guarantee is one durable queue row per
 * event, not exactly one physical delivery.
 */
export function sweepPromises(db: Database.Database, now: number, send: PromiseEventSender): SweepResult {
  const escalateFrom = now - PROMISE_ESCALATION_SECONDS
  const candidates = db.prepare(`
    SELECT * FROM promises
    WHERE status = 'open' AND due_at <= ?
      AND (nudged_at IS NULL OR (due_at <= ? AND escalated_at IS NULL))
    ORDER BY due_at, created_at, id
  `).all(now, escalateFrom) as PromiseRow[]
  const markNudged = db.prepare(
    `UPDATE promises SET nudged_at = ?, updated_at = ?
     WHERE id = ? AND status = 'open' AND due_at <= ? AND nudged_at IS NULL`,
  )
  const markEscalated = db.prepare(
    `UPDATE promises SET escalated_at = ?, updated_at = ?
     WHERE id = ? AND status = 'open' AND due_at <= ? AND escalated_at IS NULL`,
  )
  const due = (row: PromiseRow): boolean => db.transaction((): boolean => {
    if (markNudged.run(now, now, row.id, now).changes !== 1) return false
    send('system', row.agent, eventContent('due', row))
    return true
  }).immediate()
  const escalate = (row: PromiseRow): boolean => db.transaction((): boolean => {
    if (markEscalated.run(now, now, row.id, escalateFrom).changes !== 1) return false
    send('system', MAIN_AGENT_ID, eventContent('overdue_1h', row))
    return true
  }).immediate()

  const result: SweepResult = { nudged: 0, escalated: 0 }
  for (const row of candidates) {
    // A marker that is already set at read time needs no transaction; one set
    // since (another sweeper) is caught by the guard inside it.
    if (row.nudged_at === null && due(row)) result.nudged++
    if (row.escalated_at === null && escalate(row)) result.escalated++
  }
  return result
}
