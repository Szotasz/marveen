// KANBANTEXTBIDI1203: a card's title, description and test steps, and its comments, may not carry a bidi control
// or a control character other than newline, tab and carriage return (src/board-text.ts). The routes refuse it
// with a 400 naming the field and the code point; the auto-breakdown and the idea -> card writers clean it,
// since nobody retypes model output or an idea's text there. Stored rows are not migrated, and a stored bad
// text must not block an unrelated edit of the same card.
import { describe, it, expect, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import { initDatabase, getDb, createKanbanCard, getKanbanCard, getKanbanComments, createIdea } from '../db.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import { tryHandleIdeas } from '../web/routes/ideas.js'
import { firstDisallowedBoardTextChar, stripDisallowedBoardTextChars } from '../board-text.js'
import type { RouteContext } from '../web/routes/types.js'

function route(method: string, path: string, body?: unknown) {
  const out: { status: number; body: any } = { status: 200, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    setHeader() { return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : [])
  req.headers = {}
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url } as RouteContext, out }
}
const kanban = async (method: string, path: string, body?: unknown) => {
  const { ctx, out } = route(method, path, body)
  await tryHandleKanban(ctx)
  return out
}
const ideas = async (method: string, path: string, body?: unknown) => {
  const { ctx, out } = route(method, path, body)
  await tryHandleIdeas(ctx)
  return out
}
const cardCount = () => (getDb().prepare('SELECT COUNT(1) AS n FROM kanban_cards').get() as { n: number }).n

describe('the board text rule itself', () => {
  it('names the first disallowed character; newline, tab and carriage return are allowed', () => {
    expect(firstDisallowedBoardTextChar('sor1\n\tsor2\r\n')).toBeNull()
    expect(firstDisallowedBoardTextChar('Kovács 👩‍💻 עברית')).toBeNull()
    expect(firstDisallowedBoardTextChar('a\u202Eb\u0000')).toBe('U+202E')
    expect(firstDisallowedBoardTextChar('a\u001b[31m')).toBe('U+001B')
    expect(firstDisallowedBoardTextChar('a\u0085b')).toBe('U+0085')
    expect(stripDisallowedBoardTextChars('a\u202E\n\tb\u0007\r\u2066c')).toBe('a\n\tb\rc')
  })
})

describe('/api/kanban routes refuse a new disallowed character (KANBANTEXTBIDI1203)', () => {
  beforeEach(() => initDatabase(':memory:'))

  it.each([
    ['title', { title: 'Fizet\u202Ees' }, 'U+202E'],
    ['description', { title: 'Rendben', description: 'a\u001bb' }, 'U+001B'],
    ['test_steps', { title: 'Rendben', test_steps: '1. x\u2067' }, 'U+2067'],
  ])('POST with a bad %s: 400 naming field and code point, no card', async (field, body, cp) => {
    const out = await kanban('POST', '/api/kanban', { id: 'new-card', ...body })
    expect(out.status).toBe(400)
    expect(out.body.error).toContain(field)
    expect(out.body.error).toContain(cp)
    expect(getKanbanCard('new-card')).toBeUndefined()
  })

  it('POST keeps newline, tab and carriage return, also in a title (stays allowed, decision 3)', async () => {
    const out = await kanban('POST', '/api/kanban', { id: 'ok-card', title: 'Első sor\nmásodik', description: 'a\n\tb\r\n' })
    expect(out.status).toBe(200)
    expect(getKanbanCard('ok-card')).toMatchObject({ title: 'Első sor\nmásodik', description: 'a\n\tb\r\n' })
  })

  it('PUT with a NEW bad description: 400, the card is unchanged', async () => {
    createKanbanCard({ id: 'c1', title: 'C1', description: 'régi' })
    const out = await kanban('PUT', '/api/kanban/c1', { description: 'új\u202E' })
    expect(out.status).toBe(400)
    expect(out.body.error).toMatch(/description.*U\+202E/)
    expect(getKanbanCard('c1')!.description).toBe('régi')
  })

  it('a card stored with such a character before the rule: a status or priority edit, and the whole-card round trip, still pass', async () => {
    // no migration: the stored text stays, only a new write is checked
    createKanbanCard({ id: 'old', title: 'Régi\u202E', description: 'szín\u001b[31m' })
    expect((await kanban('PUT', '/api/kanban/old', { priority: 'high' })).status).toBe(200)
    const card = getKanbanCard('old')!
    // the dashboard PUTs the whole card back on an assignee edit
    const whole = await kanban('PUT', '/api/kanban/old', { ...card, assignee: 'samu' })
    expect(whole.status).toBe(200)
    expect(getKanbanCard('old')).toMatchObject({ priority: 'high', assignee: 'samu', title: 'Régi\u202E', description: 'szín\u001b[31m' })
    expect((await kanban('POST', '/api/kanban/old/move', { status: 'in_progress' })).status).toBe(200)
    // a new bad value on that card is still refused
    expect((await kanban('PUT', '/api/kanban/old', { title: 'Más\u2066' })).status).toBe(400)
  })

  it.each(['title', 'description', 'test_steps'])('a %s that is not a string: POST and PUT are refused, nothing stored', async (field) => {
    createKanbanCard({ id: 'c3', title: 'C3', description: 'régi', test_steps: 'régi' })
    const before = getKanbanCard('c3')
    for (const value of [['x'], [['x']], ['x', 'y'], true, 42, {}]) {
      const post = await kanban('POST', '/api/kanban', { id: 'new-card', title: 'Rendben', [field]: value })
      expect(post.status, JSON.stringify(value)).toBe(400)
      expect(post.body.error).toContain(field)
      expect(getKanbanCard('new-card')).toBeUndefined()
      const put = await kanban('PUT', '/api/kanban/c3', { [field]: value })
      expect(put.status, JSON.stringify(value)).toBe(400)
      expect(getKanbanCard('c3')).toEqual(before)
    }
  })

  it('a null description or test_steps still passes on the whole-card round trip', async () => {
    createKanbanCard({ id: 'c4', title: 'C4' })
    const card = getKanbanCard('c4')!
    expect(card.description ?? null).toBeNull()
    const out = await kanban('PUT', '/api/kanban/c4', { ...card, description: null, test_steps: null, assignee: 'samu' })
    expect(out.status).toBe(200)
    expect(getKanbanCard('c4')).toMatchObject({ title: 'C4', assignee: 'samu' })
  })

  it('a comment with a bidi or control character: 400 and nothing stored; newline and tab pass', async () => {
    createKanbanCard({ id: 'c2', title: 'C2' })
    const bad = await kanban('POST', '/api/kanban/c2/comments', { author: 'Geri', content: 'x\u202Ey' })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toContain('U+202E')
    expect(getKanbanComments('c2')).toEqual([])
    const ok = await kanban('POST', '/api/kanban/c2/comments', { author: 'Geri', content: 'egy\n\tkettő' })
    expect(ok.status).toBe(200)
    expect(getKanbanComments('c2').map((c) => c.content)).toEqual(['egy\n\tkettő'])
  })
})

describe('writers that carry text nobody retypes clean it (KANBANTEXTBIDI1203)', () => {
  beforeEach(() => initDatabase(':memory:'))

  it('auto-breakdown accept: the subtasks are created with the characters removed', async () => {
    createKanbanCard({ id: 'parent', title: 'Szülő' })
    const n = cardCount()
    const out = await kanban('POST', '/api/kanban/parent/breakdown/accept', {
      subtasks: [{ title: 'Rész\u202E egy', description: 'leírás\u0007\n\tkész', assignee: null, priority: 'normal' }],
    })
    expect(out.status).toBe(200)
    expect(cardCount()).toBe(n + 1)
    const child = getDb().prepare("SELECT title, description FROM kanban_cards WHERE parent_id = 'parent'").get()
    expect(child).toEqual({ title: 'Rész egy', description: 'leírás\n\tkész' })
  })

  it.each(['title', 'description'])('auto-breakdown accept: a subtask %s that is not a string is refused, no card created', async (field) => {
    createKanbanCard({ id: 'parent', title: 'Szülő' })
    const n = cardCount()
    for (const value of [['x'], [['x']], ['x', 'y'], true, 42, {}]) {
      const out = await kanban('POST', '/api/kanban/parent/breakdown/accept', {
        subtasks: [
          { title: 'Jó', description: 'jó', assignee: null, priority: 'normal' },
          { title: 'Rész', description: 'leírás', assignee: null, priority: 'normal', [field]: value },
        ],
      })
      expect(out.status, JSON.stringify(value)).toBe(400)
      expect(cardCount()).toBe(n)
      expect(getKanbanComments('parent')).toEqual([])
    }
  })

  const idea = (id: string) => createIdea({
    id, title: 'Ötlet\u202E cím', description: 'leírás\u001b\nmásodik', category: 'Egyéb', scope: 'munka', status: 'new',
    source: 'marveen', kanban_id: null, impact: null, effort: null,
  } as any)

  it('idea promote: the card gets the idea text cleaned', async () => {
    idea('i1')
    const out = await ideas('POST', '/api/ideas/i1/promote', { phase: 'plan' })
    expect(out.status).toBe(200)
    const card = getDb().prepare("SELECT title, description FROM kanban_cards WHERE title LIKE 'Ötlet%'").get()
    expect(card).toEqual({ title: 'Ötlet cím', description: 'leírás\nmásodik' })
  })

  it('idea promote-breakdown: the parent and the subtasks are cleaned', async () => {
    idea('i2')
    const out = await ideas('POST', '/api/ideas/i2/promote-breakdown', {
      subtasks: [{ title: 'Al\u2066feladat', description: 'x\u0000y' }],
    })
    expect(out.status).toBe(200)
    const rows = getDb().prepare("SELECT title, description, parent_id FROM kanban_cards WHERE project = 'Fejlesztési ötletek' ORDER BY parent_id IS NOT NULL").all() as Array<{ title: string; description: string }>
    expect(rows.map((r) => [r.title, r.description])).toEqual([['Ötlet cím', 'leírás\nmásodik'], ['Alfeladat', 'xy']])
    for (const r of rows) expect(firstDisallowedBoardTextChar(r.title + r.description)).toBeNull()
  })
})
