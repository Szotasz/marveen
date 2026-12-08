// The per-agent open-promise cap in the DOMAIN (src/promises.ts): createPromise's
// count, its immediate transaction, and PromiseLimitError -- with no HTTP and no
// application database. The `promises` table is the real minimal one, created here
// against an in-memory (or one temp-file) SQLite; config.js is mocked to a synthetic
// main agent so nothing installed is read and no transitive import pulls db.ts in.
import { describe, it, expect, afterAll, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

vi.mock('../config.js', () => ({ MAIN_AGENT_ID: 'cap-main-agent' }))

const { createPromise, closePromise, MAX_OPEN_PROMISES_PER_AGENT, PromiseLimitError } = await import('../promises.js')

// Exactly the columns createPromise and the helpers touch -- no migration, nothing else.
const PROMISES_DDL = `
  CREATE TABLE IF NOT EXISTS promises (
    id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    to_whom TEXT NOT NULL,
    what TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    card_id TEXT,
    status TEXT NOT NULL,
    close_reason TEXT,
    nudged_at INTEGER,
    escalated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`

function freshDb(path = ':memory:'): Database.Database {
  const db = new Database(path)
  db.exec(PROMISES_DDL)
  onTestFinished(() => { db.close() })
  return db
}

const input = (agent: string, what = 'a promise') => ({ agent, to_whom: 'Dani', what, due_at: 4000, card_id: null })
const openCount = (db: Database.Database, agent: string): number =>
  (db.prepare(`SELECT count(*) AS n FROM promises WHERE agent = ? AND status = 'open'`).get(agent) as { n: number }).n
/** The cap reached by real createPromise calls, not by fixtures. */
function fillOpen(db: Database.Database, agent: string, n: number): void {
  for (let i = 0; i < n; i++) expect(createPromise(db, input(agent, `promise ${i + 1}`), 1000).status).toBe('open')
}
const CAP = MAX_OPEN_PROMISES_PER_AGENT

describe('createPromise: the per-agent open cap', () => {
  it('exports_a_fixed_cap_and_a_typed_error', () => {
    expect(CAP).toBe(20)
    const err = new PromiseLimitError()
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('PromiseLimitError')
    // fixed and non-sensitive: no agent, no to_whom, no what, no deadline
    expect(err.message).toBe('an agent may hold at most 20 open promises')
    expect(Object.getPrototypeOf(PromiseLimitError).name).toBe('Error')
  })

  it(`files_${CAP - 1}_and_${CAP}_but_throws_at_${CAP + 1}`, () => {
    const db = freshDb()
    fillOpen(db, 'cap-agent', CAP - 1)
    expect(openCount(db, 'cap-agent')).toBe(CAP - 1)
    expect(createPromise(db, input('cap-agent'), 1000).status).toBe('open') // the CAPth
    expect(openCount(db, 'cap-agent')).toBe(CAP)
    const before = db.prepare('SELECT * FROM promises').all()
    const at = createPromise.bind(null, db, input('cap-agent', 'one over'), 1000)
    expect(at).toThrow(PromiseLimitError)
    expect(at).toThrow('an agent may hold at most 20 open promises')
    // nothing was written on the refusal
    expect(db.prepare('SELECT * FROM promises').all()).toEqual(before)
    expect(openCount(db, 'cap-agent')).toBe(CAP)
  })

  it('the_cap_is_per_agent_and_another_agent_may_still_file', () => {
    const db = freshDb()
    fillOpen(db, 'cap-agent', CAP)
    // exactly `input.agent` is counted: no other agent is anywhere near the cap
    expect(createPromise(db, input('other-agent'), 1000).agent).toBe('other-agent')
    fillOpen(db, 'other-agent', CAP - 1)
    expect(() => createPromise(db, input('cap-agent'), 1000)).toThrow(PromiseLimitError)
    expect(() => createPromise(db, input('other-agent'), 1000)).toThrow(PromiseLimitError)
    expect(openCount(db, 'cap-agent')).toBe(CAP)
    expect(openCount(db, 'other-agent')).toBe(CAP)
    // and a third agent, on the same table, is unaffected by both
    expect(createPromise(db, input('third-agent'), 1000).agent).toBe('third-agent')
  })

  it('closed_rows_do_not_count_and_closing_frees_capacity', () => {
    const db = freshDb()
    fillOpen(db, 'cap-agent', CAP)
    expect(() => createPromise(db, input('cap-agent'), 1000)).toThrow(PromiseLimitError)

    // one done, one withdrawn: two slots free, whatever the markers were
    const open = db.prepare(`SELECT id FROM promises WHERE agent = ? AND status = 'open' ORDER BY rowid LIMIT 2`).all('cap-agent') as Array<{ id: string }>
    expect(closePromise(db, open[0]!.id, 'cap-agent', 'done', 'finished', 2000)).toMatchObject({ kind: 'closed' })
    expect(closePromise(db, open[1]!.id, 'cap-agent', 'withdrawn', 'dropped', 2000)).toMatchObject({ kind: 'closed' })
    expect(createPromise(db, input('cap-agent'), 3000).status).toBe('open')
    expect(createPromise(db, input('cap-agent'), 3000).status).toBe('open')
    expect(() => createPromise(db, input('cap-agent'), 3000)).toThrow(PromiseLimitError)

    // a closed HISTORICAL fixture is not capacity either: only open rows count
    db.prepare(`
      INSERT INTO promises (id, agent, to_whom, what, due_at, card_id, status, close_reason, nudged_at, escalated_at, created_at, updated_at)
      VALUES ('hist0000', 'historic-agent', 'someone', 'old work', 10, NULL, 'done', 'long done', 5, 6, 1, 1)
    `).run()
    for (let i = 0; i < CAP; i++) expect(createPromise(db, input('historic-agent'), 4000).status).toBe('open')
    expect(() => createPromise(db, input('historic-agent'), 4000)).toThrow(PromiseLimitError)
  })

  it('open_rows_count_even_once_nudged_or_escalated', () => {
    const db = freshDb()
    fillOpen(db, 'cap-agent', CAP)
    db.prepare(`UPDATE promises SET nudged_at = ?, escalated_at = ? WHERE agent = ?`).run(1500, 1600, 'cap-agent')
    expect(db.prepare(`SELECT count(*) AS n FROM promises WHERE escalated_at IS NOT NULL AND status = 'open'`).get() as { n: number }).toEqual({ n: CAP })
    expect(() => createPromise(db, input('cap-agent'), 1700)).toThrow(PromiseLimitError)
  })

  it('a_non_quota_sqlite_error_propagates_unwrapped', () => {
    const db = freshDb()
    db.exec(`CREATE TRIGGER promises_refuse_insert BEFORE INSERT ON promises BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)
    expect(() => createPromise(db, input('cap-agent'), 1000)).toThrow('disk I/O error')
    expect(() => createPromise(db, input('cap-agent'), 1000)).not.toThrow(PromiseLimitError)
  })

  it('count_and_insert_run_in_one_immediate_transaction', () => {
    // better-sqlite3 has no Database#trace(); the supported instrumentation is the
    // `verbose` option on the constructor, which sees every statement it runs.
    const traced: string[] = []
    const db = new Database(':memory:', { verbose: (sql) => { traced.push(String(sql)) } })
    onTestFinished(() => { db.close() })
    db.exec(PROMISES_DDL)
    fillOpen(db, 'cap-agent', CAP - 1)
    traced.length = 0 // only the calls under test, not the setup

    createPromise(db, input('cap-agent'), 1000)

    // The trace, in order: the write lock taken first (BEGIN IMMEDIATE), then the
    // count, then the insert, then the commit. The count before the insert is what a
    // second connection meeting the lock must respect; BEGIN IMMEDIATE is what makes
    // two connections serialize instead of both counting below the cap.
    const at = (needle: string, from = 0): number => traced.findIndex((s, i) => i >= from && s.includes(needle))
    const begin = traced.findIndex((s) => s.toUpperCase().startsWith('BEGIN IMMEDIATE'))
    const count = at('SELECT count(*) AS n FROM promises', begin)
    const insert = at('INSERT INTO promises', count)
    const commit = traced.findIndex((s) => s.toUpperCase().startsWith('COMMIT'))
    expect({ begin, count, insert, commit }).toEqual({
      begin: expect.any(Number), count: expect.any(Number), insert: expect.any(Number), commit: expect.any(Number),
    })
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(count).toBeGreaterThan(begin)
    expect(insert).toBeGreaterThan(count)
    expect(commit).toBeGreaterThan(insert)
    expect(traced.slice(begin, commit + 1).join(' ').toUpperCase()).not.toContain('ROLLBACK')
    // and the same shape on the refusal: the transaction ran, so the rollback is the caller's answer.
    // Tracing stays on through the refusal -- the transaction still opens, and unwinds.
    traced.length = 0
    expect(() => createPromise(db, input('cap-agent'), 1000)).toThrow(PromiseLimitError)
    expect(traced.some((s) => s.toUpperCase().startsWith('BEGIN IMMEDIATE'))).toBe(true)
    expect(traced.some((s) => s.toUpperCase().startsWith('ROLLBACK'))).toBe(true)
    expect(traced.some((s) => /insert into promises/i.test(s))).toBe(false)
  })
})

describe('the cap holds across two connections to one database file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'promises-cap-'))
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) }) // only the test's own directory

  it('a_second_connection_sees_the_rows_and_the_same_cap', () => {
    const path = join(dir, 'promises.db')
    const first = freshDb(path)
    fillOpen(first, 'cap-agent', CAP)

    // A separate connection to the same file: the committed rows are there, and the
    // cap is evaluated against them.
    const second = new Database(path)
    onTestFinished(() => { second.close() })
    expect(openCount(second, 'cap-agent')).toBe(CAP)
    expect(() => createPromise(second, input('cap-agent'), 2000)).toThrow(PromiseLimitError)
    expect(createPromise(second, input('other-agent'), 2000).agent).toBe('other-agent')

    // and back on the first connection: the same table, the same answer
    expect(() => createPromise(first, input('cap-agent'), 2000)).toThrow(PromiseLimitError)
    expect((first.prepare('SELECT count(*) AS n FROM promises').get() as { n: number }).n).toBe(CAP + 1)
  })

  // This file proves only that the committed state is shared; the serialization itself
  // is what the trace above pins down (BEGIN IMMEDIATE, count, then insert), not a
  // sequential two-connection run.
})
