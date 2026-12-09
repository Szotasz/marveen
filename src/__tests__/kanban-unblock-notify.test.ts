// Card 08bf8326 (#567): when a blocker card reaches done and the card waiting on
// it has nothing else open, the waiting card's assignee is told once, and the
// card gets a system comment. Real in-memory DB; only the outbound inter-agent
// message is spied on.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'

const mockCreateAgentMessage = vi.fn()
let running = new Set<string>(['dex', 'zara'])

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'orin',
  BOT_NAME: 'Orin',
  OWNER_NAME: 'Owner',
}))

vi.mock('../db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db.js')>()
  return { ...actual, createAgentMessage: (...a: unknown[]) => mockCreateAgentMessage(...a) }
})

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['dex', 'zara'],
  readAgentDisplayName: (n: string) => n,
}))

vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-process.js')>()),
  isAgentRunning: (n: string) => running.has(n),
}))

import {
  initDatabase, getDb, createKanbanCard, addCardBlocker, getKanbanComments, getCardsUnblockedBy, archiveKanbanCard,
} from '../db.js'
import { tryHandleKanban } from '../web/routes/kanban.js'

async function call(method: string, path: string, body: unknown): Promise<number> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  let status = 200
  const res = {
    writeHead: vi.fn((s: number) => { status = s }),
    end: vi.fn(),
    setHeader: vi.fn(),
  } as unknown as http.ServerResponse
  const handled = await tryHandleKanban({
    req, res, path, method, url: new URL(`http://localhost${path}`),
  } as never)
  expect(handled).toBe(true)
  return status
}

// An agent closes to done only with evidence (#2026), so a done move carries one.
const move = (id: string, status: string, actor = 'zara') =>
  call('POST', `/api/kanban/${id}/move`, { status, sort_order: 0, actor, ...(status === 'done' ? { evidence: 'test' } : {}) })
const put = (id: string, fields: Record<string, unknown>) => call('PUT', `/api/kanban/${id}`, fields)

const unblockMessages = () =>
  mockCreateAgentMessage.mock.calls.filter((c) => String(c[2]).includes('feloldva'))
const systemComments = (id: string) =>
  getKanbanComments(id).filter((c) => c.author === 'system' && c.content.includes('Folytatható'))

beforeEach(() => {
  vi.clearAllMocks()
  running = new Set(['dex', 'zara'])
  initDatabase(':memory:')
  createKanbanCard({ id: 'blk-a', title: 'First step', assignee: 'zara', status: 'in_progress' })
  createKanbanCard({ id: 'wait-b', title: 'Second step', assignee: 'dex', status: 'planned' })
  addCardBlocker('wait-b', 'blk-a')
})

describe('kanban unblock notification', () => {
  it('moving the only blocker to done tells the waiting assignee once and comments the card', async () => {
    expect(await move('blk-a', 'done')).toBe(200)
    const msgs = unblockMessages()
    expect(msgs).toHaveLength(1)
    expect(msgs[0][0]).toBe('orin')
    expect(msgs[0][1]).toBe('dex')
    expect(String(msgs[0][2])).toContain('#wait-b')
    expect(String(msgs[0][2])).toContain('#blk-a')
    // Titles are free text and stay out of the message.
    expect(String(msgs[0][2])).not.toContain('Second step')
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('a reorder inside done does not notify again', async () => {
    await move('blk-a', 'done')
    mockCreateAgentMessage.mockClear()
    expect(await move('blk-a', 'done')).toBe(200)
    expect(unblockMessages()).toHaveLength(0)
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('a second open blocker keeps the card blocked: no notice until the last one closes', async () => {
    createKanbanCard({ id: 'blk-c', title: 'Other step', assignee: 'zara', status: 'in_progress' })
    addCardBlocker('wait-b', 'blk-c')
    await move('blk-a', 'done')
    expect(unblockMessages()).toHaveLength(0)
    await move('blk-c', 'done')
    expect(unblockMessages()).toHaveLength(1)
  })

  it('an archived blocker that never reached done still blocks', async () => {
    createKanbanCard({ id: 'blk-c', title: 'Dropped step', assignee: 'zara', status: 'planned' })
    addCardBlocker('wait-b', 'blk-c')
    archiveKanbanCard('blk-c')
    await move('blk-a', 'done')
    expect(unblockMessages()).toHaveLength(0)
  })

  it('the whole-card PUT to done notifies the same way', async () => {
    expect(await put('blk-a', { status: 'done' })).toBe(200)
    expect(unblockMessages()).toHaveLength(1)
  })

  it('a done or archived waiting card is not notified', async () => {
    await put('wait-b', { status: 'done' })
    mockCreateAgentMessage.mockClear()
    await move('blk-a', 'done')
    expect(unblockMessages()).toHaveLength(0)
    expect(getCardsUnblockedBy('blk-a')).toHaveLength(0)
  })

  it('the agent that closed the blocker is not told about its own waiting card', async () => {
    await move('blk-a', 'done', 'dex')
    expect(unblockMessages()).toHaveLength(0)
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('a human owner gets no prompt, only the card comment', async () => {
    createKanbanCard({ id: 'wait-h', title: 'Owner step', assignee: 'Owner', status: 'planned' })
    addCardBlocker('wait-h', 'blk-a')
    await move('blk-a', 'done')
    const targets = unblockMessages().map((c) => c[1])
    expect(targets).toEqual(['dex'])
    expect(systemComments('wait-h')).toHaveLength(1)
  })

  it('a stopped sub-agent is reported to the main agent instead', async () => {
    running = new Set(['zara'])
    await move('blk-a', 'done')
    const msgs = unblockMessages()
    expect(msgs).toHaveLength(1)
    expect(msgs[0][0]).toBe('system')
    expect(msgs[0][1]).toBe('orin')
    expect(String(msgs[0][2])).toContain('dex')
  })

  it('moving the blocker anywhere but done does nothing', async () => {
    await move('blk-a', 'waiting')
    expect(unblockMessages()).toHaveLength(0)
    expect(systemComments('wait-b')).toHaveLength(0)
  })
})

// PR2027SCRIPTNOTIFY1018: the card script moves cards in the DB directly, so the
// /move and PUT hooks never see its closings. It calls this endpoint after its
// move; the rules are the same function, and a repeat does not notify twice.
describe('POST /api/kanban/:id/notify-unblocked (the card script closing path)', () => {
  // What the script does: UPDATE the status and write the event row itself.
  function scriptClose(id: string, from: string, at: number) {
    getDb().prepare('UPDATE kanban_cards SET status = ?, updated_at = ? WHERE id = ?').run('done', at, id)
    getDb().prepare('INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, from, 'done', 'zara', at)
  }
  async function notify(id: string, body: unknown = { actor: 'zara' }): Promise<{ status: number; body: any }> {
    const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]) as unknown as http.IncomingMessage
    const out = { status: 200, body: null as any }
    const res = {
      writeHead: vi.fn((s: number) => { out.status = s }),
      end: vi.fn((chunk?: string) => { if (chunk) out.body = JSON.parse(chunk) }),
      setHeader: vi.fn(),
    } as unknown as http.ServerResponse
    const path = `/api/kanban/${id}/notify-unblocked`
    expect(await tryHandleKanban({ req, res, path, method: 'POST', url: new URL(`http://localhost${path}`) } as never)).toBe(true)
    return out
  }

  it('a script closing frees the waiting card through the endpoint: one message, one comment', async () => {
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    expect(unblockMessages()).toHaveLength(0) // the DB move alone tells nobody: the gap this closes
    const r = await notify('blk-a')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, freed: ['wait-b'], already_notified: [] })
    const msgs = unblockMessages()
    expect(msgs).toHaveLength(1)
    expect(msgs[0][1]).toBe('dex')
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('a repeated call does not notify twice', async () => {
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    await notify('blk-a')
    mockCreateAgentMessage.mockClear()
    const r = await notify('blk-a')
    expect(r.body).toEqual({ ok: true, freed: [], already_notified: ['wait-b'] })
    expect(unblockMessages()).toHaveLength(0)
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('a /move closing followed by the endpoint does not notify twice', async () => {
    await move('blk-a', 'done')
    mockCreateAgentMessage.mockClear()
    const r = await notify('blk-a')
    expect(r.body.already_notified).toEqual(['wait-b'])
    expect(unblockMessages()).toHaveLength(0)
  })

  it('a later closing (reopened, closed again) notifies again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(1_800_000_000_000))
      scriptClose('blk-a', 'in_progress', 1_800_000_000)
      await notify('blk-a')
      // The waiting card got blocked again by the reopened card, then that closed again later.
      getDb().prepare('UPDATE kanban_cards SET status = ? WHERE id = ?').run('in_progress', 'blk-a')
      vi.setSystemTime(new Date(1_800_000_600_000))
      scriptClose('blk-a', 'in_progress', 1_800_000_600)
      mockCreateAgentMessage.mockClear()
      const r = await notify('blk-a')
      expect(r.body.freed).toEqual(['wait-b'])
      expect(unblockMessages()).toHaveLength(1)
      expect(systemComments('wait-b')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('the closing agent is not told about its own waiting card', async () => {
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    await notify('blk-a', { actor: 'dex' })
    expect(unblockMessages()).toHaveLength(0)
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('refuses a card that is not done (409), an unknown card (404) and a bad body (400), notifying nobody', async () => {
    expect(await notify('blk-a')).toMatchObject({ status: 409, body: { error: 'card_not_done', current_status: 'in_progress' } })
    expect((await notify('nope')).status).toBe(404)
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    expect((await notify('blk-a', { actor: 'zara', extra: 1 })).status).toBe(400)
    expect((await notify('blk-a', { actor: true })).status).toBe(400)
    expect((await notify('blk-a', [1])).status).toBe(400)
    expect(unblockMessages()).toHaveLength(0)
    expect(systemComments('wait-b')).toHaveLength(0)
  })

  it('an empty body is accepted (no actor)', async () => {
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    const r = await notify('blk-a', undefined)
    expect(r.status).toBe(200)
    expect(unblockMessages()).toHaveLength(1)
  })

  // KANBANSYSCOMMENT1130: `system` is the server's own comment author, and the dedupe above trusts it.
  const comment = (id: string, author: unknown, content: string) =>
    call('POST', `/api/kanban/${id}/comments`, { author, content })
  // The server's note, word for word (the seq is the rowid): unrefused, it made the dedupe skip the real notice.
  const unblockNote = () => {
    const { seq } = getDb().prepare('SELECT rowid AS seq FROM kanban_cards WHERE id = ?').get('blk-a') as { seq: number }
    return `A(z) #${seq} kártya kész lett, és ez volt az utolsó, amire ez a kártya várt. Folytatható.`
  }

  it('an API caller cannot write the server\'s unblock note, so it cannot pre-empt the real notice', async () => {
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    expect(await comment('wait-b', 'system', unblockNote())).toBe(400)
    expect(systemComments('wait-b')).toHaveLength(0)
    const r = await notify('blk-a')
    expect(r.body).toEqual({ ok: true, freed: ['wait-b'], already_notified: [] })
    expect(unblockMessages()).toHaveLength(1)
  })

  it('refuses every spelling a reader takes for "system", nothing stored', async () => {
    for (const author of ['system', 'System', ' SYSTEM ', 'sys\u200Btem', 'sys­tem', 'ｓｙｓｔｅｍ',
      'system:dispatch', 'System: x']) {
      expect(await comment('wait-b', author, 'x'), JSON.stringify(author)).toBe(400)
    }
    expect(getKanbanComments('wait-b')).toHaveLength(0)
  })

  it('refuses every non-string author, nothing stored, nobody told', async () => {
    for (const author of [['system'], ['system:dispatch'], [['system']], ['ordinary'], ['system', 'ordinary'],
      true, 42, {}, { author: 'system' }]) {
      expect(await comment('wait-b', author, 'x'), JSON.stringify(author)).toBe(400)
      expect(getKanbanComments('wait-b')).toHaveLength(0)
    }
    // JSON cannot carry `undefined`; falsy non-strings keep the pre-existing 400.
    for (const author of [null, false, 0]) {
      expect(await comment('wait-b', author, 'x'), JSON.stringify(author)).toBe(400)
      expect(getKanbanComments('wait-b')).toHaveLength(0)
    }
    expect(unblockMessages()).toHaveLength(0)
  })

  it('an array author cannot forge the unblock note or suppress the real notice', async () => {
    scriptClose('blk-a', 'in_progress', Math.floor(Date.now() / 1000))
    expect(await comment('wait-b', ['system'], unblockNote())).toBe(400)
    expect(await comment('wait-b', [['system']], unblockNote())).toBe(400)
    expect(getKanbanComments('wait-b')).toHaveLength(0)
    const r = await notify('blk-a')
    expect(r.body).toEqual({ ok: true, freed: ['wait-b'], already_notified: [] })
    expect(unblockMessages()).toHaveLength(1)
    expect(systemComments('wait-b')).toHaveLength(1)
  })

  it('an ordinary string author may still mark its comment automated', async () => {
    expect(await call('POST', '/api/kanban/wait-b/comments', { author: 'dex', content: 'x', automated: true })).toBe(200)
    const rows = getDb().prepare('SELECT author, content, automated FROM kanban_comments WHERE card_id = ?').all('wait-b')
    expect(rows).toEqual([{ author: 'dex', content: 'x', automated: 1 }])
  })

  it('refuses every non-string content, nothing stored', async () => {
    for (const content of [['x'], [['x']], ['x', 'y'], true, 42, {}, { content: 'x' }]) {
      expect(await call('POST', '/api/kanban/wait-b/comments', { author: 'dex', content }), JSON.stringify(content)).toBe(400)
      expect(getKanbanComments('wait-b')).toHaveLength(0)
    }
    // Falsy non-strings keep the pre-existing 400.
    for (const content of [null, false, 0]) {
      expect(await call('POST', '/api/kanban/wait-b/comments', { author: 'dex', content }), JSON.stringify(content)).toBe(400)
      expect(getKanbanComments('wait-b')).toHaveLength(0)
    }
  })

  it('other authors that only contain the word still comment', async () => {
    for (const author of ['dex', 'systemd', 'Systems team', 'system-admin', 'my system']) {
      expect(await comment('wait-b', author, 'x'), author).toBe(200)
    }
    expect(getKanbanComments('wait-b')).toHaveLength(5)
  })
})
