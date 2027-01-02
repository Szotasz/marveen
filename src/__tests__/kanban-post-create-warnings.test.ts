// POST /api/kanban -- a card without project or due date is still created, and the
// response carries a soft `warnings` array (+ `warning_text` in the install's agent-text language). POST is
// warn-only by design (see the unknown-key comment in routes/kanban.ts): a
// missing field must never refuse the card.
//
// Same postCtx shape as kanban-post-agent-alias.test.ts.
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  it('warning_text follows the language: Hungarian by default, English on request', () => {
    expect(kanbanCreateWarningText(['missing_project', 'missing_due_date'])).toContain('projekt és határidő')
    expect(kanbanCreateWarningText(['missing_project', 'missing_due_date'], 'en')).toBe(
      'The card was created, but it has no project or due date. Worth adding: the board can be ordered by priority and due date.')
    expect(kanbanCreateWarningText(['missing_project'], 'en')).toContain('has no project.')
    expect(kanbanCreateWarningText(['missing_due_date'], 'en')).toContain('has no due date.')
    expect(kanbanCreateWarningText([], 'en')).toBe('')
  })
  it('the route passes the install language (agentTextLang), not a fixed Hungarian text', () => {
    const route = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'routes', 'kanban.ts'), 'utf-8')
    expect(route).toContain('kanbanCreateWarningText(warnings, agentTextLang())')
  })
})
