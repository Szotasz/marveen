// Promise log v1: the startup migration of the `promises` table (initDatabase in src/db.ts).
//
// This file imports ONLY src/db.ts and Node/SQLite builtins -- never the domain
// module (src/promises.ts) -- so every assertion is about what startup does to a
// database file, and on a checkout without the feature each one fails on behaviour
// (no table, no index) instead of on a missing import.
import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { getDb, initDatabase } from '../db.js'

interface Column { cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number }
interface SchemaRow { type: string; name: string; tbl_name: string; sql: string }
type SqliteError = InstanceType<typeof Database.SqliteError>

// The table's columns, in the order the DDL declares them.
const COLUMNS = [
  'id', 'agent', 'to_whom', 'what', 'due_at', 'card_id',
  'status', 'close_reason', 'nudged_at', 'escalated_at', 'created_at', 'updated_at',
] as const

// The feature's whole migration: two idempotent statements, and nothing else.
const TABLE_DDL = oneLine(`
  CREATE TABLE IF NOT EXISTS promises (
    id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    to_whom TEXT NOT NULL,
    what TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    card_id TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','done','withdrawn')),
    close_reason TEXT,
    nudged_at INTEGER,
    escalated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`)
const INDEX_DDL = 'CREATE INDEX IF NOT EXISTS idx_promises_status_due ON promises(status, due_at)'
// sqlite_master keeps a CREATE TABLE without its IF NOT EXISTS clause.
const STORED_TABLE_DDL = TABLE_DDL.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TABLE')

// Facts from BEFORE the feature, so they are literals rather than a "before" the test reads back after a startup
// has already run once: these two tables' columns (their DDL in db.ts is older than the promises table), and the
// schema version pragma, which no migration in db.ts touches.
const SESSIONS_COLUMNS = ['chat_id', 'session_id', 'updated_at', 'message_count']
const TEAM_NOTES_COLUMNS = ['id', 'assignee', 'content', 'due_date', 'created_at', 'created_by', 'deleted_at', 'deleted_by', 'delete_reason']
const USER_VERSION = 0

// Sentinels in tables that existed before the feature: a startup that adds the
// promises table must leave every one of them exactly as it was.
const SESSION_SENTINEL = { chat_id: 'promises-mig-chat', session_id: 'sess-promises-mig', updated_at: 1700000000, message_count: 7 }
const KANBAN_SENTINEL = { id: 'promig000', title: 'promises migration sentinel card', status: 'planned', created_at: 1700000001, updated_at: 1700000002 }
const NOTE_SENTINEL = { id: 'promignote', assignee: 'mindenki', content: 'promises migration sentinel note', created_at: 1700000003, created_by: 'promises-mig' }

const dir = mkdtempSync(join(tmpdir(), 'promises-migration-'))
afterAll(() => {
  // Leave the module's handle on a live in-memory database, and remove the fixtures.
  initDatabase(':memory:')
  rmSync(dir, { recursive: true, force: true })
})

function oneLine(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}
const columnNames = (d: Database.Database, table: string): string[] => (d.prepare(`PRAGMA table_info("${table}")`).all() as Column[]).map((c) => c.name)
const tableInfo = (d: Database.Database, table = 'promises'): Column[] => d.prepare(`PRAGMA table_info("${table}")`).all() as Column[]
const schema = (d: Database.Database): SchemaRow[] =>
  d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all() as SchemaRow[]
const promiseIndexes = (d: Database.Database): string[] =>
  (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'promises' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
const createTableSql = (d: Database.Database): string =>
  (d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'promises'").get() as { sql: string } | undefined)?.sql ?? ''

/**
 * Runs `startups` and returns every SQL string it hands to SQLite that mentions the
 * promises table (whitespace collapsed): what the feature's migration actually does.
 */
function statementsAboutPromises(startups: () => void): string[] {
  const seen: string[] = []
  const record = (sql: string) => { if (/\bpromises\b/i.test(sql)) seen.push(oneLine(sql)) }
  const exec = Database.prototype.exec
  const prepare = Database.prototype.prepare
  const execSpy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
    record(sql)
    return exec.call(this, sql)
  })
  const prepareSpy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
    record(sql)
    return prepare.call(this, sql)
  })
  try {
    startups()
  } finally {
    execSpy.mockRestore()
    prepareSpy.mockRestore()
  }
  return seen
}

/** What a startup must not touch: every table's columns, the DDL text, and the sentinel rows. */
function snapshot(d: Database.Database) {
  const tables = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
  return {
    schema: schema(d),
    columns: tables.map((table) => ({ table, columns: tableInfo(d, table) })),
    sessions: d.prepare('SELECT * FROM sessions WHERE chat_id = ?').all(SESSION_SENTINEL.chat_id),
    kanbanCards: d.prepare('SELECT * FROM kanban_cards WHERE id = ?').all(KANBAN_SENTINEL.id),
    teamNotes: d.prepare('SELECT * FROM team_notes WHERE id = ?').all(NOTE_SENTINEL.id),
  }
}

function insertSentinels(d: Database.Database): void {
  d.prepare('INSERT INTO sessions (chat_id, session_id, updated_at, message_count) VALUES (?, ?, ?, ?)')
    .run(SESSION_SENTINEL.chat_id, SESSION_SENTINEL.session_id, SESSION_SENTINEL.updated_at, SESSION_SENTINEL.message_count)
  d.prepare('INSERT INTO kanban_cards (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(KANBAN_SENTINEL.id, KANBAN_SENTINEL.title, KANBAN_SENTINEL.status, KANBAN_SENTINEL.created_at, KANBAN_SENTINEL.updated_at)
  d.prepare('INSERT INTO team_notes (id, assignee, content, created_at, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(NOTE_SENTINEL.id, NOTE_SENTINEL.assignee, NOTE_SENTINEL.content, NOTE_SENTINEL.created_at, NOTE_SENTINEL.created_by)
}

interface Fixture {
  id: string
  agent: string
  to_whom: string
  what: string
  due_at: number
  card_id: string | null
  status: string
  close_reason: string | null
  nudged_at: number | null
  escalated_at: number | null
  created_at: number
  updated_at: number
}

/** A row written straight into the table, every column given: the shape startup must carry across unchanged. */
function insertPromise(d: Database.Database, p: Fixture): void {
  d.prepare(`
    INSERT INTO promises (id, agent, to_whom, what, due_at, card_id, status, close_reason, nudged_at, escalated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.id, p.agent, p.to_whom, p.what, p.due_at, p.card_id, p.status, p.close_reason, p.nudged_at, p.escalated_at, p.created_at, p.updated_at)
}

/** One promise per status, each with the reminder markers a long-running install would have. */
const FIXTURES: Fixture[] = [
  // open, its due reminder already queued: still waiting for the escalation
  { id: 'aaaaaaaa', agent: 'agent-a', to_whom: 'Anni', what: 'open promise', due_at: 1700000100, card_id: 'card0001', status: 'open', close_reason: null, nudged_at: 1700000100, escalated_at: null, created_at: 1700000003, updated_at: 1700000100 },
  // done after both reminders
  { id: 'bbbbbbbb', agent: 'agent-b', to_whom: 'Bence', what: 'done promise', due_at: 1700000200, card_id: null, status: 'done', close_reason: '  shipped in 2.1  ', nudged_at: 1700000200, escalated_at: 1700000800, created_at: 1700000004, updated_at: 1700000900 },
  // withdrawn before any reminder was due, so both markers are still NULL
  { id: 'cccccccc', agent: 'agent-c', to_whom: 'Cecilia', what: 'withdrawn promise', due_at: 1700000300, card_id: 'card0003', status: 'withdrawn', close_reason: 'asked to drop it\n(no longer needed)', nudged_at: null, escalated_at: null, created_at: 1700000005, updated_at: 1700000006 },
]

describe('promises table migration', () => {
  it('migration_creates_promises_table', () => {
    const statements = statementsAboutPromises(() => initDatabase(':memory:'))
    const d = getDb()

    // The feature's migration is exactly its two statements, and the table they create is precisely the specified DDL.
    expect(statements).toEqual([TABLE_DDL, INDEX_DDL])
    expect(oneLine(createTableSql(d))).toBe(STORED_TABLE_DDL)

    const info = tableInfo(d)
    // exactly the named columns, in order, with their types
    expect(info.map((c) => c.name)).toEqual(COLUMNS)
    expect(Object.fromEntries(info.map((c) => [c.name, c.type]))).toEqual({
      id: 'TEXT', agent: 'TEXT', to_whom: 'TEXT', what: 'TEXT', due_at: 'INTEGER', card_id: 'TEXT',
      status: 'TEXT', close_reason: 'TEXT', nudged_at: 'INTEGER', escalated_at: 'INTEGER', created_at: 'INTEGER', updated_at: 'INTEGER',
    })
    expect(info.filter((c) => c.pk === 1).map((c) => c.name)).toEqual(['id'])
    // NOT NULL on the required columns
    expect(info.filter((c) => c.notnull === 1).map((c) => c.name))
      .toEqual(['agent', 'to_whom', 'what', 'due_at', 'status', 'created_at', 'updated_at'])
    // nullable: card_id, close_reason and both reminder markers
    for (const name of ['card_id', 'close_reason', 'nudged_at', 'escalated_at']) {
      const c = info.find((x) => x.name === name)
      expect(c, name).toBeDefined()
      expect(c!.notnull, name).toBe(0)
      expect(c!.dflt_value, name).toBeNull()
    }

    // status: default 'open', and a CHECK that admits only the three statuses
    const status = info.find((c) => c.name === 'status')!
    expect(status.dflt_value).toBe("'open'")
    expect(status.notnull).toBe(1)
    expect(createTableSql(d)).toMatch(/CHECK\(status IN \('open','done','withdrawn'\)\)/)
    // a plain table: no foreign key on card_id, and no trigger of its own
    expect(d.prepare('PRAGMA foreign_key_list(promises)').all()).toEqual([])
    expect(d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'promises'").all()).toEqual([])
    // no migration marker
    expect(d.pragma('user_version', { simple: true })).toBe(USER_VERSION)

    // the index is on (status, due_at), in that order, and exists once
    expect(promiseIndexes(d)).toEqual(['idx_promises_status_due', 'sqlite_autoindex_promises_1'])
    const indexColumns = d.prepare('PRAGMA index_info(idx_promises_status_due)').all() as { seqno: number; name: string }[]
    expect(indexColumns.map((c) => [c.seqno, c.name])).toEqual([[0, 'status'], [1, 'due_at']])

    // behaviour: the default status is open, and the nullable columns start as SQL NULL
    d.prepare("INSERT INTO promises (id, agent, to_whom, what, due_at, created_at, updated_at) VALUES ('f1e2d3c4', 'agent-a', 'Anni', 'a promise', 1700000000, 1700000000, 1700000000)").run()
    expect(d.prepare("SELECT * FROM promises WHERE id = 'f1e2d3c4'").get()).toStrictEqual({
      id: 'f1e2d3c4', agent: 'agent-a', to_whom: 'Anni', what: 'a promise', due_at: 1700000000,
      card_id: null, status: 'open', close_reason: null, nudged_at: null, escalated_at: null, created_at: 1700000000, updated_at: 1700000000,
    })
  })

  it('migration_is_idempotent_on_existing_file', () => {
    const path = join(dir, 'idempotent.db')
    initDatabase(path)
    let d = getDb()
    insertSentinels(d)
    for (const p of FIXTURES) insertPromise(d, p)
    const before = snapshot(d)
    d.close()

    // starting up again on the same file, twice, as a restart after a restart
    const statements = statementsAboutPromises(() => { initDatabase(path); initDatabase(path) })

    // The app's new handle...
    d = getDb()
    expect(snapshot(d)).toEqual(before)
    expect(promiseIndexes(d)).toEqual(['idx_promises_status_due', 'sqlite_autoindex_promises_1'])
    expect(d.pragma('user_version', { simple: true })).toBe(USER_VERSION)
    expect(d.prepare('SELECT * FROM promises ORDER BY id').all()).toStrictEqual(FIXTURES)
    // ...and an independent one: every id, marker, reason and timestamp as written, one index
    const other = new Database(path, { readonly: true })
    try {
      expect(other.prepare('SELECT * FROM promises ORDER BY id').all()).toStrictEqual(FIXTURES)
      expect(other.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_promises_status_due'").get()).toEqual({ n: 1 })
      expect(other.prepare('SELECT * FROM sessions WHERE chat_id = ?').get(SESSION_SENTINEL.chat_id)).toStrictEqual(SESSION_SENTINEL)
      expect(other.prepare('SELECT * FROM kanban_cards WHERE id = ?').get(KANBAN_SENTINEL.id)).toMatchObject(KANBAN_SENTINEL)
    } finally {
      other.close()
    }
    // A restart re-runs the same two idempotent statements and nothing else about the table.
    expect(statements).toEqual([TABLE_DDL, INDEX_DDL, TABLE_DDL, INDEX_DDL])
  })

  it('migration_upgrades_without_existing_table_changes', () => {
    const path = join(dir, 'upgrade.db')
    initDatabase(path)
    let d = getDb()
    insertSentinels(d)
    insertPromise(d, FIXTURES[0])
    // A database from before the feature: only the new table (and, with it, its
    // index) is missing. Everything else is exactly what a real upgrade starts from.
    d.exec('DROP TABLE promises')
    expect(tableInfo(d)).toEqual([])
    const before = snapshot(d)
    d.close()

    expect(() => { initDatabase(path); initDatabase(path) }).not.toThrow()

    d = getDb()
    expect(columnNames(d, 'promises')).toEqual(COLUMNS)
    expect(promiseIndexes(d)).toEqual(['idx_promises_status_due', 'sqlite_autoindex_promises_1'])
    expect(d.prepare('SELECT count(*) AS n FROM promises').get()).toEqual({ n: 0 })

    // The ONLY additions are the table and its index; every pre-existing table keeps its DDL text, its columns and its rows.
    const after = snapshot(d)
    const added = after.schema.filter((row) => row.tbl_name === 'promises')
    expect(added.map((row) => [row.type, row.name])).toEqual([['index', 'idx_promises_status_due'], ['table', 'promises']])
    expect(after.schema.filter((row) => row.tbl_name !== 'promises')).toEqual(before.schema)
    expect(after.columns.filter((t) => t.table !== 'promises')).toEqual(before.columns)
    expect(after.sessions).toStrictEqual(before.sessions)
    expect(after.kanbanCards).toStrictEqual(before.kanbanCards)
    expect(after.teamNotes).toStrictEqual(before.teamNotes)

    // ...and measured against what was there before the feature, not only against the previous startup:
    // the sentinel tables still have exactly their old columns, and no schema-version marker was set.
    expect(columnNames(d, 'sessions')).toEqual(SESSIONS_COLUMNS)
    expect(columnNames(d, 'team_notes')).toEqual(TEAM_NOTES_COLUMNS)
    expect(d.pragma('user_version', { simple: true })).toBe(USER_VERSION)
  })

  it('migration_status_check_rejects_unknown_status', () => {
    initDatabase(':memory:')
    const d = getDb()
    const valid: Fixture = {
      id: 'dddddddd', agent: 'agent-d', to_whom: 'Dóri', what: 'an otherwise valid fixture', due_at: 1700000400, card_id: 'card0004',
      status: 'open', close_reason: null, nudged_at: null, escalated_at: null, created_at: 1700000007, updated_at: 1700000007,
    }

    let caught: unknown
    try {
      insertPromise(d, { ...valid, status: 'other' })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Database.SqliteError)
    expect((caught as SqliteError).code).toBe('SQLITE_CONSTRAINT_CHECK')
    expect((caught as Error).message).toMatch(/CHECK constraint failed: status IN \('open','done','withdrawn'\)/)
    expect(d.prepare('SELECT count(*) AS n FROM promises').get()).toEqual({ n: 0 })

    // control: the same row with a status the CHECK admits is inserted
    const legal: Record<string, string> = { dddddddd: 'open', eeeeeeee: 'done', ffffffff: 'withdrawn' }
    for (const [id, status] of Object.entries(legal)) {
      expect(() => insertPromise(d, { ...valid, id, status }), status).not.toThrow()
    }
    expect(d.prepare('SELECT id, status FROM promises ORDER BY id').all()).toEqual(Object.entries(legal).map(([id, status]) => ({ id, status })))
  })

  it('migration_does_not_swallow_a_ddl_error', () => {
    // A database that already holds a table of this name with OTHER columns: CREATE TABLE IF NOT EXISTS skips it, and
    // the CREATE INDEX cannot succeed. Startup must fail and say so -- never swallow the error and run on with a
    // "promises" that is not the table the code expects.
    const path = join(dir, 'clash.db')
    initDatabase(path)
    let d = getDb()
    d.exec('DROP TABLE promises')
    d.exec('CREATE TABLE promises (id INTEGER PRIMARY KEY, note TEXT)')
    d.prepare('INSERT INTO promises (id, note) VALUES (1, ?)').run('not ours')
    d.close()

    let caught: unknown
    try {
      initDatabase(path)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Database.SqliteError)
    expect((caught as SqliteError).code).toBe('SQLITE_ERROR')
    expect((caught as Error).message).toMatch(/no such column: status/)

    // The failure changed nothing: the foreign table and its row are as they were, and no index was created.
    const raw = new Database(path, { readonly: true })
    try {
      expect(raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'promises'").get()).toEqual({ sql: 'CREATE TABLE promises (id INTEGER PRIMARY KEY, note TEXT)' })
      expect(raw.prepare('SELECT * FROM promises').all()).toEqual([{ id: 1, note: 'not ours' }])
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'promises'").all()).toEqual([])
    } finally {
      raw.close()
    }
    initDatabase(':memory:') // the failed startup left the module's handle on that file
  })
})
