// POST /api/kanban -- a card without project or due date is still created, and the
// response carries a soft `warnings` array (+ Hungarian `warning_text`). POST is
// warn-only by design (see the unknown-key comment in routes/kanban.ts): a
// missing field must never refuse the card.
//
// Same postCtx shape as kanban-post-agent-alias.test.ts.
import { describe, it, expect, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import { initDatabase, getKanbanCard } from '../db.js'
import { tryHandleKanban, kanbanCreateWarnings, kanbanCreateWarningText } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'

function postCtx(payload: unknown): { ctx: RouteContext; out: { status: number; body: any } } {
  const out: { status: number; body: any } = { status: 200, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    setHeader() { return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const req: any = Readable.from([Buffer.from(JSON.stringify(payload))])
  const url = new URL('http://localhost:3420/api/kanban')
  return { ctx: { req, res, path: url.pathname, method: 'POST', url } as RouteContext, out }
}

async function post(payload: unknown) {
  const { ctx, out } = postCtx(payload)
  expect(await tryHandleKanban(ctx)).toBe(true)
  return out
}

describe('POST /api/kanban -- missing project / due date is warned, not rejected', () => {
  beforeEach(() => { initDatabase(':memory:') })

  it('neither project nor due date: created, both warnings, Hungarian text', async () => {
    const out = await post({ title: 'Bare card' })
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
    expect(getKanbanCard(out.body.id)?.title).toBe('Bare card')
    expect(out.body.warnings).toEqual(['missing_project', 'missing_due_date'])
    expect(out.body.warning_text).toContain('projekt és határidő')
  })

  it('only the project missing', async () => {
    const out = await post({ title: 'Dated', due_date: '2026-12-15' })
    expect(out.status).toBe(200)
    expect(getKanbanCard(out.body.id)?.due_date).toBe(Date.parse('2026-12-15T00:00:00Z') / 1000)
    expect(out.body.warnings).toEqual(['missing_project'])
    expect(out.body.warning_text).toContain('nincs megadva projekt.')
  })

  it('only the due date missing; a blank project counts as missing too', async () => {
    const out = await post({ title: 'Project only', project: 'ACME2026_A-001' })
    expect(out.body.warnings).toEqual(['missing_due_date'])
    expect(out.body.warning_text).toContain('nincs megadva határidő.')
    const blank = await post({ title: 'Blank project', project: '   ', due_date: 1_800_000_000 })
    expect(blank.status).toBe(200)
    expect(blank.body.warnings).toEqual(['missing_project'])
  })

  it('both present: the response has no warnings key at all (unchanged shape)', async () => {
    const out = await post({ title: 'Complete', project: 'P-1', due_date: 1_800_000_000 })
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, id: out.body.id })
  })

  it('an unparseable due date is stored as NULL, so it is warned as missing', async () => {
    const out = await post({ title: 'Bad date', project: 'P-1', due_date: '12.15.2026' })
    expect(out.status).toBe(200)
    expect(getKanbanCard(out.body.id)?.due_date).toBeNull()
    expect(out.body.warnings).toEqual(['missing_due_date'])
  })
})

describe('kanbanCreateWarnings / kanbanCreateWarningText', () => {
  it('pure helpers agree with the route', () => {
    expect(kanbanCreateWarnings({})).toEqual(['missing_project', 'missing_due_date'])
    expect(kanbanCreateWarnings({ project: 'X', due_date: null })).toEqual(['missing_due_date'])
    expect(kanbanCreateWarnings({ project: 'X', due_date: '2026-12-15' })).toEqual([])
    expect(kanbanCreateWarningText([])).toBe('')
  })
})
