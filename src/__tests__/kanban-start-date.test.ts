// Planned start date (kanban_cards.start_date): the day work on a card is
// planned to begin, drawn as the left end of its timeline bar.
//
// Under test:
//   1. normaliseCardDate accepts exactly three shapes (epoch seconds as a
//      number or text, "YYYY-MM-DD", an ISO timestamp with an explicit offset)
//      and a bare date becomes UTC midnight -- the instant the dashboard's own
//      date input produces, so the edit modal reads the same day back; every
//      other shape (V8's legacy Date.parse formats, millisecond timestamps,
//      impossible calendar days) becomes null instead of a wrong date;
//   2. POST and PUT /api/kanban accept start_date (POST without an
//      unknown-field warning), and a PUT that does not send it leaves it alone;
//   3. the column survives the testing-status table rebuild on an old database.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  initDatabase, getDb, createKanbanCard, getKanbanCard, updateKanbanCard, normaliseCardDate,
  MAX_CARD_EPOCH_SECONDS,
} from '../db.js'
import { logger } from '../logger.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'

const OCT10 = Date.UTC(2026, 9, 10) / 1000

function routeCtx(method: 'POST' | 'PUT', path: string, payload: unknown) {
  const out: { status: number; body: any } = { status: 200, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    setHeader() { return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const req: any = Readable.from([Buffer.from(JSON.stringify(payload))])
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url } as RouteContext, out }
}

describe('normaliseCardDate', () => {
  it('passes integer seconds through and floors fractional ones', () => {
    expect(normaliseCardDate(OCT10)).toBe(OCT10)
    expect(normaliseCardDate(OCT10 + 0.7)).toBe(OCT10)
  })

  it('reads seconds sent as text, also in a decimal shape', () => {
    expect(normaliseCardDate(String(OCT10))).toBe(OCT10)
    expect(normaliseCardDate(` ${OCT10}.0 `)).toBe(OCT10)
  })

  it('turns a bare YYYY-MM-DD into UTC midnight, the same instant the date input sends', () => {
    expect(normaliseCardDate('2026-10-10')).toBe(OCT10)
    expect(normaliseCardDate('2026-10-10')).toBe(Math.floor(new Date('2026-10-10').getTime() / 1000))
    // the edit modal reads the value back with toISOString: it must be the same day
    expect(new Date(normaliseCardDate('2026-10-10')! * 1000).toISOString().slice(0, 10)).toBe('2026-10-10')
  })

  it('accepts a full ISO timestamp with an explicit offset', () => {
    expect(normaliseCardDate('2026-10-10T00:00:00Z')).toBe(OCT10)
    expect(normaliseCardDate('2026-10-10T00:00:00.000Z')).toBe(OCT10)
    expect(normaliseCardDate('2026-10-10T02:00:00+02:00')).toBe(OCT10)
    expect(normaliseCardDate('2026-10-10T02:00+0200')).toBe(OCT10)
  })

  // Review on #1862: each of these went through the old Date.parse fallback
  // and was stored as a WRONG date (day-first read month-first, local
  // midnight, 2001 defaults, milliseconds stored as seconds).
  it('maps the legacy Date.parse shapes and millisecond timestamps to null, not a wrong date', () => {
    for (const v of [
      '12.09.2026', '12/09/2026', // day-first, stored as 9 December
      '2026.09.12', '2026. 09. 12.', // local midnight, the modal showed 11 September
      '-5', 'Sep 12', // 2001-05-01 and 2001-09-12
      1790000000123, '1790000000123', // milliseconds, as a number and as text
      '2026-10-10T00:00:00', // ISO without an offset: depends on the server's timezone
      '2026-02-30', '2026-13-01', // not a calendar day (V8 rolls 02-30 over to 2 March)
      -5,
    ]) {
      expect(normaliseCardDate(v), String(v)).toBeNull()
    }
  })

  it('keeps the largest second-shaped value and refuses the bound itself', () => {
    expect(normaliseCardDate(MAX_CARD_EPOCH_SECONDS - 1)).toBe(MAX_CARD_EPOCH_SECONDS - 1)
    expect(normaliseCardDate(MAX_CARD_EPOCH_SECONDS)).toBeNull()
  })

  it('maps empty and unparseable input to null instead of storing it', () => {
    for (const v of [null, undefined, '', 'next week', Number.NaN, {}]) {
      expect(normaliseCardDate(v)).toBeNull()
    }
  })
})

describe('start_date on create and update', () => {
  beforeEach(() => { initDatabase(':memory:') })

  it('createKanbanCard stores a normalised start_date, and null when absent', () => {
    createKanbanCard({ id: 's1', title: 'Planned', start_date: '2026-10-10' })
    createKanbanCard({ id: 's2', title: 'Unplanned' })
    expect(getKanbanCard('s1')!.start_date).toBe(OCT10)
    expect(getKanbanCard('s2')!.start_date).toBeNull()
  })

  it('updateKanbanCard sets, keeps and clears start_date', () => {
    createKanbanCard({ id: 's3', title: 'Card' })
    expect(updateKanbanCard('s3', { start_date: OCT10 })).toBe(true)
    expect(getKanbanCard('s3')!.start_date).toBe(OCT10)
    updateKanbanCard('s3', { title: 'Renamed' })
    expect(getKanbanCard('s3')!.start_date).toBe(OCT10)
    updateKanbanCard('s3', { start_date: null })
    expect(getKanbanCard('s3')!.start_date).toBeNull()
  })
})

describe('start_date over HTTP', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    initDatabase(':memory:')
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
  })
  afterEach(() => { warn.mockRestore() })

  it('POST /api/kanban stores start_date and does not warn about it as unknown', async () => {
    const { ctx, out } = routeCtx('POST', '/api/kanban', { title: 'With start', start_date: '2026-10-10' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
    expect(getKanbanCard(out.body.id)!.start_date).toBe(OCT10)
    expect(warn).not.toHaveBeenCalled()
  })

  it('PUT /api/kanban/:id accepts start_date (no 400 unknown field)', async () => {
    createKanbanCard({ id: 'h1', title: 'Card' })
    const { ctx, out } = routeCtx('PUT', '/api/kanban/h1', { start_date: OCT10 })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
    expect(getKanbanCard('h1')!.start_date).toBe(OCT10)
  })

  // KANBANDUEINVALID1227: these used to answer 200 and clear the stored date.
  it.each([
    ['due_date', '2026-02-30'], ['due_date', OCT10 * 1000], ['due_date', '2026.10.10'], ['due_date', true],
    ['start_date', '2026-02-30'], ['start_date', 'tomorrow'],
  ])('PUT refuses an unreadable %s (%s) and saves nothing', async (field, value) => {
    createKanbanCard({ id: 'bad', title: 'Before', due_date: OCT10, start_date: OCT10 })
    const { ctx, out } = routeCtx('PUT', '/api/kanban/bad', { title: 'After', [field]: value })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toContain(field)
    expect(getKanbanCard('bad')).toMatchObject({ title: 'Before', due_date: OCT10, start_date: OCT10 })
  })

  it.each([[null], [''], [' ']])('PUT still clears the dates with %j', async (empty) => {
    createKanbanCard({ id: 'clr', title: 'Card', due_date: OCT10, start_date: OCT10 })
    const { ctx, out } = routeCtx('PUT', '/api/kanban/clr', { due_date: empty, start_date: empty })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
    expect(getKanbanCard('clr')).toMatchObject({ due_date: null, start_date: null })
  })

  it('PUT keeps legacy unreadable dates echoed back unchanged', async () => {
    createKanbanCard({ id: 'old', title: 'Card' })
    getDb().prepare('UPDATE kanban_cards SET due_date = ?, start_date = ? WHERE id = ?').run('12.09.2026', '10.09.2026', 'old')
    const { ctx, out } = routeCtx('PUT', '/api/kanban/old', { assignee: 'dev-a', due_date: '12.09.2026', start_date: '10.09.2026' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
    expect(getKanbanCard('old')).toMatchObject({ assignee: 'dev-a', due_date: '12.09.2026', start_date: '10.09.2026' })
  })

  it('PUT on a missing card stays a 404, also with an unreadable date', async () => {
    const { ctx, out } = routeCtx('PUT', '/api/kanban/none', { due_date: '2026-02-30' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(404)
  })
})

describe('start_date migration', () => {
  it('survives the testing-status table rebuild on an old database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'start-date-mig-'))
    const file = join(dir, 'old.db')
    try {
      const old = new Database(file)
      old.exec(`CREATE TABLE kanban_cards (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
        status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','waiting','done')),
        assignee TEXT, priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
        due_date INTEGER, sort_order REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, archived_at INTEGER)`)
      old.close()
      initDatabase(file)
      const cols = (getDb().prepare('PRAGMA table_info(kanban_cards)').all() as { name: string }[]).map((c) => c.name)
      const sql = (getDb().prepare("SELECT sql FROM sqlite_master WHERE name='kanban_cards'").get() as { sql: string }).sql
      expect(sql).toContain("'testing'")
      expect(cols).toContain('start_date')
    } finally {
      initDatabase(':memory:')
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
