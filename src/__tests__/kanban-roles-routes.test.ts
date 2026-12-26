// The role table on the HTTP routes and in the fleet import: a person's write is refused with an answer to act on, a
// card the machine files goes in without its owner.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'

vi.mock('../db.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../db.js')>()), backfillEmbeddings: async () => 0 }))

import { initDatabase, getDb, createIdea, createKanbanCard, getChildCards, getKanbanCard, getKanbanComments, listKanbanCards } from '../db.js'
import { BOT_NAME } from '../config.js'
import { KanbanRoleError, parseRoleTable, roleRefusalAnswer, writeRoleTable } from '../kanban-roles.js'
import { importFleet } from '../web/fleet-transfer.js'
import { tryHandleIdeas } from '../web/routes/ideas.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'

/** The route, and web.ts's answer where the rule refused the write. */
async function call(method: string, path: string, payload?: unknown): Promise<{ status: number; body: any }> {
  const out: { status: number; body: any } = { status: 200, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    setHeader() { return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const req: any = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))])
  req.headers = {}
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req, res, path: url.pathname, method, url } as RouteContext
  try {
    expect(await tryHandleKanban(ctx) || await tryHandleIdeas(ctx)).toBe(true)
  } catch (err) {
    if (!(err instanceof KanbanRoleError)) throw err
    return { status: 409, body: roleRefusalAnswer(err, url.pathname) }
  }
  return out
}

const load = (): void => writeRoleTable(getDb(), parseRoleTable(JSON.stringify({
  mod: 'megállít', munkafajtak: ['kód', 'szöveg'], projektek: ['projekt-egy'],
  ugynokok: { 'agent-a': { munka: { 'kód': ['projekt-egy'] } }, 'agent-b': { munka: { 'szöveg': ['*'] } } },
}), ['agent-a', 'agent-b', BOT_NAME]))

beforeEach(() => { initDatabase(':memory:') })

describe('the kanban routes', () => {
  it('a refused card is a 409 with the names and the kinds, and nothing is written', async () => {
    load()
    const refused = await call('POST', '/api/kanban', { title: 'T', assignee: 'agent-b', work_kind: 'kód', project: 'projekt-egy' })
    expect(refused).toMatchObject({ status: 409, body: { reason: 'role_refused', allowed: ['agent-a'], kinds: ['kód', 'szöveg'] } })
    expect(refused.body.error).toMatch(/assignee nélkül.*megkaphatja: agent-a/)
    expect(listKanbanCards({ includeArchived: true })).toEqual([])
    const made = await call('POST', '/api/kanban', { title: 'T', assignee: 'agent-a', work_kind: 'kód', project: 'projekt-egy' })
    expect(made.status).toBe(200)
    expect(getKanbanCard(made.body.id)).toMatchObject({ assignee: 'agent-a', work_kind: 'kód' })
  })

  it('an edit and a move take the kind and the project along', async () => {
    createKanbanCard({ id: 'c1', title: 'T' })
    load()
    expect((await call('PUT', '/api/kanban/c1', { assignee: 'agent-a' })).status).toBe(409)
    expect((await call('PUT', '/api/kanban/c1', { assignee: 'agent-a', work_kind: 'kód', project: 'projekt-egy' })).status).toBe(200)
    createKanbanCard({ id: 'c2', title: 'T', assignee: undefined })
    getDb().prepare("UPDATE kanban_cards SET assignee = 'agent-a', status = 'planned', work_kind = 'kód', project = 'projekt-egy' WHERE id = 'c2'").run()
    expect((await call('POST', '/api/kanban/c2/move', { status: 'in_progress', sort_order: 0, work_kind: 'szöveg' })).status).toBe(409)
    expect(getKanbanCard('c2')).toMatchObject({ status: 'planned', work_kind: 'kód' })
    for (const bad of ['', 5, 'k\u202eód']) {
      expect((await call('POST', '/api/kanban/c2/move', { status: 'in_progress', sort_order: 0, work_kind: bad })).status).toBe(400)
      expect((await call('POST', '/api/kanban/c2/move', { status: 'in_progress', sort_order: 0, project: bad })).status).toBe(400)
    }
    expect((await call('POST', '/api/kanban/c2/move', { status: 'in_progress', sort_order: 0, work_kind: 'kód', project: 'projekt-egy' })).status).toBe(200)
    expect(getKanbanCard('c2')?.status).toBe('in_progress')
  })

  it('GET /api/kanban/roles gives the form its suggestions, and nothing while the rule is off', async () => {
    expect((await call('GET', '/api/kanban/roles')).body).toEqual({ mode: null, kinds: [], projects: [], problem: null })
    load()
    expect((await call('GET', '/api/kanban/roles')).body).toEqual({ mode: 'stop', kinds: ['kód', 'szöveg'], projects: ['projekt-egy'], problem: null })
  })

  it("a colleague's board does not learn the agents' names", () => {
    const err = new KanbanRoleError('[SZEREP-KAPU] agent-a', ['agent-a'], ['kód'])
    expect(JSON.stringify(roleRefusalAnswer(err, '/api/board/cards'))).not.toMatch(/agent-a|kód/)
    expect(roleRefusalAnswer(err, '/api/board/cards')).toMatchObject({ reason: 'role_refused' })
  })
})

describe('cards the machine files', () => {
  it('an accepted breakdown: every subtask goes in, with the kind and project of the parent, the refused one without its owner', async () => {
    createKanbanCard({ id: 'p1', title: 'P', assignee: 'agent-a', work_kind: 'kód', project: 'projekt-egy' })
    load()
    const r = await call('POST', '/api/kanban/p1/breakdown/accept', { subtasks: [{ title: 'one', assignee: null }, { title: 'two', assignee: 'agent-b' }] })
    expect(r.status).toBe(200)
    const children = Object.fromEntries(getChildCards('p1').map((c) => [c.title, c]))
    expect(children.one).toMatchObject({ assignee: 'agent-a', work_kind: 'kód', project: 'projekt-egy' })
    expect(children.two).toMatchObject({ assignee: null, work_kind: 'kód', project: 'projekt-egy' })
    expect(getKanbanComments(children.two!.id)[0]?.content).toMatch(/eredeti felelős: agent-b/)
  })

  it('a promoted idea, alone and with its subtasks', async () => {
    const idea = (id: string): void => createIdea({ id, title: `idea ${id}`, description: null, category: 'x', scope: 'x', status: 'new', source: 'x', kanban_id: null } as unknown as Parameters<typeof createIdea>[0])
    idea('i1'); idea('i2')
    load()
    const one = await call('POST', '/api/ideas/i1/promote', { phase: 'plan' })
    expect(one.status).toBe(200)
    expect(getKanbanCard(one.body.kanban_id)?.assignee).toBeNull()
    const many = await call('POST', '/api/ideas/i2/promote-breakdown', { subtasks: [{ title: 'one', assignee: 'agent-a' }, { title: 'two', assignee: 'Outside Author' }] })
    expect(many.body.child_count).toBe(2)
    expect(getChildCards(many.body.parent_id).map((c) => [c.title, c.assignee]).sort()).toEqual([['one', null], ['two', 'Outside Author']])
  })

  it('a fleet import: a refused card does not take the rest of the restore with it', () => {
    load()
    const card = (id: string, over: Record<string, unknown>): Record<string, unknown> => ({ id, title: id, status: 'planned', priority: 'normal', sort_order: 0, created_at: 1, updated_at: 1, ...over })
    const result = importFleet(JSON.stringify({
      schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', sourceHost: 'test-host', agents: [], skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
      kanban: { cards: [card('f1', { assignee: 'agent-b' }), card('f2', { assignee: 'agent-a', work_kind: 'kód', project: 'projekt-egy' })], comments: [], cardEvents: [], labels: [], cardLabels: [] },
      ideaBox: { ideas: [], comments: [], statusLog: [] },
      dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
    }), { apply: true }) as { errors?: string[] }
    expect(result.errors ?? []).toEqual([])
    expect(getKanbanCard('f1')?.assignee).toBeNull()
    expect(getKanbanComments('f1')[0]?.content).toMatch(/eredeti felelős: agent-b/)
    expect(getKanbanCard('f2')).toMatchObject({ assignee: 'agent-a', work_kind: 'kód' })
  })
})
