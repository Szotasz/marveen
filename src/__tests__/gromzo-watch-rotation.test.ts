// GROMZOWATCHROT1224: the Gromzo watcher reads at most 50 cards a round. The least recently checked come first, so an
// answer on the newest card is read however many older ones the owner leaves unanswered; a fifth of the round is kept for
// closed requests, so the open ones never starve them. A row counts as checked before mxd is asked about it, whatever
// comes of that; the order is a growing number, not a time. The DB is in memory (one test: a temp file); mxd is a fake call.
import { it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { initDatabase, createApproval, getDb, getApprovalGromzoPost, pendingApprovalGromzoPosts, recordApprovalGromzoPost, resolveApproval } from '../db.js'
import { gromzoDecisionTick, type GromzoDecisionDeps } from '../web/agent-create-gromzo.js'
import type { MxdDashReply } from '../web/mxd-dash.js'
import { logger } from '../logger.js'

const MXD_HASH = 'd'.repeat(64)
const T0 = 1_798_000_000
const at = (s: number) => vi.setSystemTime((T0 + s) * 1000)
const OPEN: MxdDashReply = { ok: true, state: 'open', hash: MXD_HASH }
const NO: MxdDashReply = { ok: true, state: 'answered', choice: 'reject', note: '', hash: MXD_HASH, consumed: false }

let n = 0
/** [count] cards, one posted each second from [from] on; closed: their requests timed out right away. */
function cards(count: number, from = 0, { category = 'email_send', closed = false } = {}): string[] {
  return Array.from({ length: count }, (_, i) => {
    at(from + i)
    const id = `rot-${String(n++).padStart(5, '0')}`
    createApproval({ id, agent_id: 'samu', category, action_description: 'x', action_payload: null, timeout_at: T0 + 86400, content_hash: 'a'.repeat(64) })
    recordApprovalGromzoPost(id, MXD_HASH, 'c'.repeat(64))
    if (closed) resolveApproval(id, 'timeout', 'samu')
    return id
  })
}
/** An mxd where every card is open, except the given ones; it notes whom it was asked about. */
function mxd(special: Record<string, MxdDashReply | Error> = {}, onAsk: (id: string) => void = () => {}) {
  let asked: string[] = []
  const deps: GromzoDecisionDeps = {
    call: async (r) => {
      const id = String(r.id)
      asked.push(id); onAsk(id)
      const x = special[id] ?? OPEN
      if (x instanceof Error) throw x
      return x
    },
    alert: () => {},
  }
  return { round: async () => { asked = []; const out = await gromzoDecisionTick(deps); return { asked, out } } }
}

const warn = vi.spyOn(logger, 'warn')
beforeEach(() => { initDatabase(':memory:'); vi.useFakeTimers({ toFake: ['Date'] }); at(0); warn.mockClear() })
afterEach(() => { vi.useRealTimers() })

it('60 open cards, the owner answers the newest: read in the second round; a round never asks about more than 50', async () => {
  const ids = cards(60)
  const m = mxd({ [ids[59]]: NO })
  const first = await m.round()
  expect(first.asked).toEqual(ids.slice(0, 50))
  const second = await m.round()
  expect(second.asked).toEqual([...ids.slice(50), ...ids.slice(0, 40)])
  expect(second.out).toContainEqual({ approvalId: ids[59], outcome: 'rejected:decided' })
})

it('100 open and 25 closed: 40 and 10 a round, the open ones first; all read within ceil(100/40) and ceil(25/10) rounds', async () => {
  const closed = cards(25, 0, { closed: true })
  const open = cards(100, 100)
  const m = mxd()
  const seen = new Set<string>()
  for (const [openSeen, closedSeen] of [[40, 10], [80, 20], [100, 25]]) {
    const { asked } = await m.round()
    expect(asked.map((id) => open.includes(id))).toEqual([...Array(40).fill(true), ...Array(10).fill(false)])
    asked.forEach((id) => seen.add(id))
    expect([open.filter((id) => seen.has(id)).length, closed.filter((id) => seen.has(id)).length]).toEqual([openSeen, closedSeen])
  }
})

it('50 open cards do not keep a closed one from being read: its answer arrives in the first round', async () => {
  const [late] = cards(1, 0, { closed: true })
  cards(50, 10)
  expect((await mxd({ [late]: NO }).round()).out).toContainEqual({ approvalId: late, outcome: 'rejected:not_pending' })
})

it('what one side leaves free the other uses', () => {
  for (const [open, closed, openTaken, closedTaken] of [[45, 20, 40, 10], [60, 3, 47, 3], [60, 0, 50, 0], [10, 60, 10, 40], [0, 60, 0, 50], [30, 20, 30, 20]]) {
    initDatabase(':memory:')
    cards(closed, 0, { closed: true })
    cards(open, 100)
    const got = pendingApprovalGromzoPosts()
    expect([open, closed, got.filter((r) => r.approval_status === 'pending').length, got.filter((r) => r.approval_status === 'timeout').length]).toEqual([open, closed, openTaken, closedTaken])
  }
})

it('up to 50 cards: every round reads every one', async () => {
  const ids = [...cards(5, 0, { closed: true }), ...cards(45, 10)].sort()
  const m = mxd()
  for (let i = 0; i < 3; i++) expect((await m.round()).asked.sort()).toEqual(ids)
})

it('cards mxd never answers for do not hold up the rest', async () => {
  const ids = cards(60)
  const m = mxd({ ...Object.fromEntries(ids.slice(0, 59).map((id) => [id, new Error('timeout')])), [ids[59]]: NO })
  await m.round()
  expect((await m.round()).out).toContainEqual({ approvalId: ids[59], outcome: 'rejected:decided' })
})

it('rows of a category without a card kind are marked too: 50 of them do not keep an ordinary card waiting', async () => {
  const unknown = cards(50, 0, { category: 'credential_alias' })
  const [card] = cards(1, 100)
  const m = mxd({ [card]: NO })
  expect((await m.round()).out).toEqual(unknown.map((approvalId) => ({ approvalId, outcome: 'unknown_category' })))
  expect((await m.round()).out).toContainEqual({ approvalId: card, outcome: 'rejected:decided' })
})

it('a row is marked right before mxd is asked about it, one by one: a round that stops leaves the rest unmarked', async () => {
  const ids = cards(5)
  const marked = () => ids.filter((id) => getApprovalGromzoPost(id)!.last_checked_seq !== null)
  const seen: string[][] = []
  await mxd({}, () => { seen.push(marked()) }).round()
  expect(seen).toEqual(ids.map((_, i) => ids.slice(0, i + 1)))
})

it('the mark cannot be written: logged, and the answer is read all the same', async () => {
  const [id] = cards(1)
  getDb().exec("CREATE TRIGGER no_mark BEFORE UPDATE OF last_checked_seq ON approval_gromzo_posts BEGIN SELECT RAISE(ABORT, 'locked'); END")
  expect((await mxd({ [id]: NO }).round()).out).toEqual([{ approvalId: id, outcome: 'rejected:decided' }])
  expect(warn.mock.calls.filter((c) => String(c[1]).includes('could not mark')).map((c) => c[0])).toEqual([{ approvalId: id, err: 'locked' }])
})

it('the clock set back between rounds: every card still takes its turn', async () => {
  const ids = cards(60)
  const m = mxd()
  const reads = new Map(ids.map((id) => [id, 0]))
  for (const clock of [9000, 5000, 1000, 800, 600, 400]) {
    at(clock)
    for (const id of (await m.round()).asked) reads.set(id, reads.get(id)! + 1)
  }
  expect([...reads.values()]).toEqual(Array(60).fill(5))
})

it('an install from before the column: its cards count as never checked, each read before any is read again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gromzo-rotation-'))
  try {
    const file = join(dir, 'test.db')
    initDatabase(file)
    getDb().exec('ALTER TABLE approval_gromzo_posts DROP COLUMN last_checked_seq')
    const ids = cards(60)
    initDatabase(file)
    expect(ids.map((id) => getApprovalGromzoPost(id)!.last_checked_seq)).toEqual(Array(60).fill(null))
    const m = mxd()
    const asked = [...(await m.round()).asked, ...(await m.round()).asked]
    expect(asked.slice(0, 60)).toEqual(ids)
  } finally {
    initDatabase(':memory:')
    rmSync(dir, { recursive: true, force: true })
  }
})
