// Inbox delivery leases: reserveInboxForAgent keeps the rows pending under a lease and a receipt,
// acknowledgeInboxForAgent is what delivers them. Real SQLite, fake timers (the helpers read Date.now() only).
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const TMP = mkdtempSync(join(tmpdir(), 'inbox-delivery-lease-'))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), STORE_DIR: TMP }))

vi.mock('../logger.js', () => {
  const l: any = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
  l.child = () => l
  return { logger: l }
})

const dbm = await import('../db.js')
import type { AgentMessage } from '../db.js'

const db = () => dbm.getDb()
const row = (id: number) => db().prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessage
const lease = (id: number) => db().prepare('SELECT * FROM inbox_delivery_leases WHERE message_id = ?').get(id) as
  { message_id: number; recipient: string; receipt_hash: string; expires_at: number; attempt: number } | undefined
const sigLog = (id: number) => db().prepare('SELECT delivered FROM inbound_sig_log WHERE msg_id = ?').get(id) as { delivered: number } | undefined
const leaseCount = () => Number((db().prepare('SELECT count(*) AS n FROM inbox_delivery_leases').get() as { n: number }).n)
// The test's own stand-in for "a signed row": only the column being non-null decides whether a delivery counts.
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0)

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  dbm.initDatabase(':memory:')
})
afterAll(() => { rmSync(TMP, { recursive: true, force: true }) })
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  db().prepare('DELETE FROM agent_messages').run()
  db().prepare('DELETE FROM inbound_sig_log').run()
})
afterEach(() => { vi.useRealTimers() })

const markSigned = (id: number) => db().prepare('UPDATE agent_messages SET inbound_sig = ? WHERE id = ?').run('dummy-signature', id)
const markUnsigned = (id: number) => db().prepare('UPDATE agent_messages SET inbound_sig = NULL WHERE id = ?').run(id)

describe('reserveInboxForAgent', () => {
  it('returns pending rows of the recipient in delivery order up to the cap and changes nothing stored', () => {
    const low = dbm.createAgentMessage('peer-a', 'main', 'first in')
    const high = dbm.createAgentMessage('peer-b', 'main', 'high one', null, null, { priority: 1 })
    const other = dbm.createAgentMessage('peer-a', 'someone-else', 'not for main')
    expect(dbm.INBOX_DELIVERY_LEASE_SECONDS).toBe(30)

    const r = dbm.reserveInboxForAgent('main', 1)
    expect(r.receipt).toMatch(/^[0-9a-f]{64}$/)
    expect(r.messages.map((m) => m.id)).toEqual([high.id])
    expect(r.messages[0].redelivered_at ?? null).toBeNull()
    expect(row(high.id).redelivered_at).toBeNull()

    const all = dbm.reserveInboxForAgent('main', 10)
    expect(all.messages.map((m) => m.id)).toEqual([low.id])
    expect(all.receipt).not.toBe(r.receipt)
    expect(dbm.reserveInboxForAgent('main', 10)).toEqual({ messages: [], receipt: null })

    for (const m of [low, high, other]) {
      expect(row(m.id).status).toBe('pending')
      expect(row(m.id).seen_at).toBeNull()
      expect(row(m.id).delivered_at).toBeNull()
      expect(sigLog(m.id)).toBeUndefined()
    }
    expect(leaseCount()).toBe(2)
    expect(lease(high.id)).toMatchObject({ recipient: 'main', expires_at: T0 / 1000 + 30, attempt: 1 })
    expect(lease(low.id)!.receipt_hash).not.toBe(r.receipt)
    expect((db().prepare('SELECT receipt_hash FROM inbox_delivery_leases WHERE message_id = ?').get(high.id) as { receipt_hash: string }).receipt_hash)
      .toMatch(/^[0-9a-f]{64}$/)
  })

  it('a second reserve while the lease is live returns nothing for those rows, other rows still come', () => {
    const first = dbm.createAgentMessage('peer-a', 'main', 'held')
    const r = dbm.reserveInboxForAgent('main', 10)
    expect(r.messages.map((m) => m.id)).toEqual([first.id])
    expect(dbm.reserveInboxForAgent('main', 10)).toEqual({ messages: [], receipt: null })

    const later = dbm.createAgentMessage('peer-a', 'main', 'arrived during the lease')
    const second = dbm.reserveInboxForAgent('main', 10)
    expect(second.messages.map((m) => m.id)).toEqual([later.id])
    expect(lease(first.id)!.attempt).toBe(1)
    expect(sigLog(first.id)).toBeUndefined()
  })

  it('after the lease expires the same rows come back with the freshness marker and attempt 2', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'try again')
    const first = dbm.reserveInboxForAgent('main', 10)
    expect(first.messages[0].redelivered_at ?? null).toBeNull()

    vi.setSystemTime(T0 + 29_000)
    expect(dbm.reserveInboxForAgent('main', 10)).toEqual({ messages: [], receipt: null })

    vi.setSystemTime(T0 + 31_000)
    const again = dbm.reserveInboxForAgent('main', 10)
    expect(again.messages.map((x) => x.id)).toEqual([m.id])
    expect(again.messages[0].redelivered_at).toBe((T0 + 31_000) / 1000)
    expect(again.receipt).not.toBe(first.receipt)
    expect(lease(m.id)).toMatchObject({ attempt: 2, expires_at: (T0 + 31_000) / 1000 + 30 })
    // wrapper-only: the stored row and the signature are untouched
    expect(row(m.id)).toMatchObject({ status: 'pending', redelivered_at: null, seen_at: null, delivered_at: null, inbound_sig: m.inbound_sig })

    vi.setSystemTime(T0 + 62_000)
    const third = dbm.reserveInboxForAgent('main', 10)
    expect(lease(m.id)!.attempt).toBe(3)
    expect(third.messages[0].redelivered_at).toBe((T0 + 62_000) / 1000)
  })

  it('drops leases of rows that are no longer pending', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'closed meanwhile')
    dbm.reserveInboxForAgent('main', 10)
    dbm.markMessageDone(m.id, 'ok')
    vi.setSystemTime(T0 + 31_000)
    expect(dbm.reserveInboxForAgent('main', 10)).toEqual({ messages: [], receipt: null })
    expect(leaseCount()).toBe(0)
  })

  it('a lease further away than one lease period does not hide a pending row (a hand-written far-future lease)', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'must not be hidden')
    const now = Math.floor(T0 / 1000)
    db().prepare('INSERT INTO inbox_delivery_leases (message_id, recipient, receipt_hash, expires_at, attempt) VALUES (?, ?, ?, ?, 1)')
      .run(m.id, 'main', 'f'.repeat(64), now + 10 * 365 * 24 * 3600)
    expect(dbm.reserveInboxForAgent('main', 10).messages.map((x) => x.id)).toEqual([m.id])
    // Positive control: an ordinary live lease (within one period) still blocks.
    expect(dbm.reserveInboxForAgent('main', 10)).toEqual({ messages: [], receipt: null })
  })

  it('throws RangeError for a limit outside 1..100 and writes nothing', () => {
    dbm.createAgentMessage('peer-a', 'main', 'stays pending')
    for (const bad of [0, -1, 1.5, 101, Number.NaN]) {
      expect(() => dbm.reserveInboxForAgent('main', bad)).toThrow(RangeError)
    }
    expect(leaseCount()).toBe(0)
    expect(dbm.reserveInboxForAgent('main', 100).messages.length).toBe(1)
    db().prepare('DELETE FROM inbox_delivery_leases').run()
    db().prepare("UPDATE agent_messages SET status = 'pending'").run()
  })
})

describe('acknowledgeInboxForAgent', () => {
  it('delivers exactly the reserved rows and counts them', () => {
    const a = dbm.createAgentMessage('peer-a', 'main', 'a')
    const b = dbm.createAgentMessage('peer-b', 'main', 'b')
    const untouched = dbm.createAgentMessage('peer-c', 'main', 'c')
    const r = dbm.reserveInboxForAgent('main', 2)
    expect(r.messages.map((m) => m.id)).toEqual([a.id, b.id])

    vi.setSystemTime(T0 + 5_000)
    expect(dbm.acknowledgeInboxForAgent('main', r.receipt!)).toBe(2)
    for (const id of [a.id, b.id]) {
      expect(row(id)).toMatchObject({ status: 'delivered', delivered_at: (T0 + 5_000) / 1000, seen_at: (T0 + 5_000) / 1000 })
      expect(lease(id)).toBeUndefined()
    }
    expect(row(untouched.id).status).toBe('pending')
    expect(dbm.reserveInboxForAgent('main', 10).messages.map((m) => m.id)).toEqual([untouched.id])
  })

  it('a second ACK with the same receipt returns 0 and changes nothing', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'once')
    markUnsigned(m.id) // the delivery counter has its own describe below
    const r = dbm.reserveInboxForAgent('main', 10)
    expect(dbm.acknowledgeInboxForAgent('main', r.receipt!)).toBe(1)
    expect(dbm.acknowledgeInboxForAgent('main', r.receipt!)).toBe(0)
    expect(row(m.id).delivered_at).toBe(T0 / 1000)
    expect(sigLog(m.id)).toBeUndefined()
  })

  it('the first receipt is stale after a re-reservation', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'lapsed')
    const first = dbm.reserveInboxForAgent('main', 10)
    vi.setSystemTime(T0 + 31_000)
    const second = dbm.reserveInboxForAgent('main', 10)
    expect(second.receipt).not.toBeNull()

    expect(dbm.acknowledgeInboxForAgent('main', first.receipt!)).toBe(0)
    expect(row(m.id)).toMatchObject({ status: 'pending', delivered_at: null, seen_at: null })
    expect(lease(m.id)!.attempt).toBe(2)

    expect(dbm.acknowledgeInboxForAgent('main', second.receipt!)).toBe(1)
    expect(row(m.id).status).toBe('delivered')
  })

  it('an expired receipt returns 0', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'too late')
    const r = dbm.reserveInboxForAgent('main', 10)
    vi.setSystemTime(T0 + 30_000)
    expect(dbm.acknowledgeInboxForAgent('main', r.receipt!)).toBe(0)
    expect(row(m.id).status).toBe('pending')
    expect(lease(m.id)).toBeDefined()
  })

  it('wrong recipient, malformed and unknown receipts return 0 and change nothing', () => {
    const m = dbm.createAgentMessage('peer-a', 'main', 'not yours')
    const r = dbm.reserveInboxForAgent('main', 10)
    expect(dbm.acknowledgeInboxForAgent('other', r.receipt!)).toBe(0)
    const unknown = '0'.repeat(64)
    expect(unknown).not.toBe(r.receipt)
    expect(dbm.acknowledgeInboxForAgent('main', unknown)).toBe(0)
    for (const bad of ['', 'zz', r.receipt!.slice(0, 63), r.receipt! + '00', r.receipt!.toUpperCase(), 'g' + r.receipt!.slice(1)]) {
      expect(dbm.acknowledgeInboxForAgent('main', bad)).toBe(0)
    }
    expect(row(m.id)).toMatchObject({ status: 'pending', delivered_at: null, seen_at: null })
    expect(lease(m.id)!.attempt).toBe(1)
    expect(sigLog(m.id)).toBeUndefined()
  })

  it('a row closed (done / failed) during its lease stays closed after the ACK', () => {
    const done = dbm.createAgentMessage('peer-a', 'main', 'finished elsewhere')
    const failed = dbm.createAgentMessage('peer-b', 'main', 'failed elsewhere')
    const open = dbm.createAgentMessage('peer-c', 'main', 'still open')
    const r = dbm.reserveInboxForAgent('main', 10)
    expect(r.messages.length).toBe(3)
    expect(dbm.markMessageDone(done.id, 'already handled')).toBe(true)
    expect(dbm.markMessageFailed(failed.id, 'boom')).toBe(true)

    expect(dbm.acknowledgeInboxForAgent('main', r.receipt!)).toBe(1)
    expect(row(done.id)).toMatchObject({ status: 'done', result: 'already handled', seen_at: null })
    expect(row(failed.id)).toMatchObject({ status: 'failed', result: 'boom', seen_at: null, delivered_at: null })
    expect(row(open.id).status).toBe('delivered')
    expect(sigLog(done.id)).toBeUndefined()
    expect(sigLog(failed.id)).toBeUndefined()
  })
})

describe('signed-delivery counting', () => {
  it('counts a signed row once, at the ACK, and never at the reserve', () => {
    const signed = dbm.createAgentMessage('peer-a', 'main', 'signed one')
    markSigned(signed.id)
    const unsigned = dbm.createAgentMessage('peer-b', 'main', 'unsigned one')
    markUnsigned(unsigned.id)
    expect(row(signed.id).inbound_sig).toBe('dummy-signature')
    expect(row(unsigned.id).inbound_sig).toBeNull()

    const r = dbm.reserveInboxForAgent('main', 10)
    expect(r.messages.length).toBe(2)
    expect(sigLog(signed.id)).toBeUndefined()
    expect(sigLog(unsigned.id)).toBeUndefined()

    // reserved again after a lapse: still not counted
    vi.setSystemTime(T0 + 31_000)
    const again = dbm.reserveInboxForAgent('main', 10)
    expect(sigLog(signed.id)).toBeUndefined()

    expect(dbm.acknowledgeInboxForAgent('main', again.receipt!)).toBe(2)
    expect(sigLog(signed.id)).toEqual({ delivered: 1 })
    expect(sigLog(unsigned.id)).toBeUndefined()

    expect(dbm.acknowledgeInboxForAgent('main', again.receipt!)).toBe(0)
    expect(sigLog(signed.id)).toEqual({ delivered: 1 })
    expect(sigLog(unsigned.id)).toBeUndefined()
  })
})

describe('initDatabase is idempotent with the lease table', () => {
  it('keeps the lease table, its rows and the pending rows across a second init on one file', () => {
    const file = join(TMP, 'idempotent.db')
    dbm.initDatabase(file)
    const m = dbm.createAgentMessage('peer-a', 'main', 'survives a restart')
    const r = dbm.reserveInboxForAgent('main', 10)
    expect(r.messages.map((x) => x.id)).toEqual([m.id])

    dbm.initDatabase(file)
    const names = db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inbox_delivery_leases'").all()
    expect(names.length).toBe(1)
    expect(row(m.id)).toMatchObject({ status: 'pending', delivered_at: null, seen_at: null })
    expect(lease(m.id)).toMatchObject({ recipient: 'main', attempt: 1 })

    // the lease is still live after the reopen: nothing to reserve, the old receipt still acknowledges
    expect(dbm.reserveInboxForAgent('main', 10)).toEqual({ messages: [], receipt: null })
    expect(dbm.acknowledgeInboxForAgent('main', r.receipt!)).toBe(1)
    expect(row(m.id).status).toBe('delivered')
  })
})
