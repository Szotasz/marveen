// drain-inbox reserve/ACK receipt boundary: rows stay pending until the hook ACKs after printing.
// A lost reserve response (hook timeout) must not lose messages: unacknowledged rows return after the
// lease. Real loopback http server, in-memory database, no credentials, no tmux.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const TMP = mkdtempSync(join(tmpdir(), 'drain-receipt-'))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  MAIN_AGENT_ID: 'main-fixture',
  PROJECT_ROOT: TMP,
  STORE_DIR: join(TMP, 'store'),
  DATA_DIR: join(TMP, 'data'),
}))

const dbm = await import('../db.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { OWNER_REDELIVERY_NOTE } = await import('../web/agent-message-wrap.js')

const HEX64 = /^[0-9a-f]{64}$/
let server: http.Server
let base = ''

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  dbm.initDatabase(':memory:')
  server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const handled = await tryHandleAgents({
        req, res, path: url.pathname, method: req.method, url, auth: { kind: 'token' },
      } as any, '')
      if (!handled) { res.writeHead(404); res.end() }
    })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  rmSync(TMP, { recursive: true, force: true })
})

const T0 = new Date('2026-01-01T12:00:00Z')
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0) })
afterEach(() => { vi.useRealTimers() })

type Reply = { status: number; body: any }
async function call(method: string, agent = 'main-fixture', body?: string, query = ''): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/agents/${agent}/drain-inbox${query}`, { method, headers: { 'Content-Type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: any = null
        try { parsed = JSON.parse(text) } catch { /* non-JSON body is fine for the oversize case */ }
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}
const reserve = (query = '') => call('POST', 'main-fixture', JSON.stringify({ protocol: 2, action: 'reserve' }), query)
const ack = (receipt: string, query = '') => call('POST', 'main-fixture', JSON.stringify({ protocol: 2, action: 'ack', receipt }), query)

const db = () => dbm.getDb()
const create = (content: string) => dbm.createAgentMessage('some-peer', 'main-fixture', content)
const row = (id: number) => db().prepare('SELECT id, status, seen_at, delivered_at FROM agent_messages WHERE id = ?').get(id) as
  { id: number; status: string; seen_at: number | null; delivered_at: number | null }
const expectPending = (id: number) => {
  const r = row(id)
  expect([r.status, r.seen_at, r.delivered_at], `row ${id}`).toEqual(['pending', null, null])
}
const reserveOk = (b: any) => { expect(b.protocol).toBe(2); expect(b.receipt).toMatch(HEX64) }

beforeEach(() => { db().prepare('DELETE FROM agent_messages').run() })

describe('drain-inbox protocol probe', () => {
  it('GET returns {protocol: 2} and leaves a pending message pending', async () => {
    const m = create('still waiting for the main agent')
    const r = await call('GET')
    expect([r.status, r.body]).toEqual([200, { protocol: 2 }])
    expect(row(m.id).status).toBe('pending')
    expectPending(m.id)
  })

  // A reservation keeps the row 'pending' too, so the status alone cannot tell a probe from a reserve: a GET that
  // reserved would hide the row from the hook's real reserve for the whole lease, and the inbox would stall.
  it('GET reserves nothing: no lease row for the message, and the next reserve gets it at once', async () => {
    const m = create('the probe must not hold me')
    expect((await call('GET')).status).toBe(200)
    expect(db().prepare('SELECT count(*) AS n FROM inbox_delivery_leases WHERE message_id = ?').get(m.id)).toEqual({ n: 0 })
    const r = await reserve()
    expect(r.body.count).toBe(1)
    reserveOk(r.body)
    expect(r.body.text).toContain('the probe must not hold me')
  })
})

describe('reserve / ack', () => {
  it('reserve wraps and returns a receipt without delivering; ack delivers once, a repeated ack does nothing', async () => {
    const m = create('hello from a peer')
    const r = await reserve()
    expect(r.status).toBe(200)
    expect(r.body.count).toBe(1)
    reserveOk(r.body)
    expect(r.body.text).toContain('hello from a peer')
    expectPending(m.id)

    const again = await reserve()
    expect([again.status, again.body.count, again.body.receipt]).toEqual([200, 0, null])

    const a = await ack(r.body.receipt)
    expect([a.status, a.body]).toEqual([200, { protocol: 2, acknowledged: 1 }])
    const d = row(m.id)
    expect(d.status).toBe('delivered')
    expect(d.seen_at).not.toBeNull()

    const repeat = await ack(r.body.receipt)
    expect(repeat.body.acknowledged).toBe(0)
  })

  it('a lost reserve response is not a lost message: the row returns after the lease and only the new receipt acks', async () => {
    const m = create('print me again if the hook timed out')
    const first = await reserve()
    expect(first.body.count).toBe(1)
    reserveOk(first.body)
    expectPending(m.id)

    vi.setSystemTime(T0.getTime() + 31_000)
    const second = await reserve()
    expect(second.body.count).toBe(1)
    reserveOk(second.body)
    expect(second.body.receipt).not.toBe(first.body.receipt)
    expect(second.body.text).toContain(String(m.id))

    expect((await ack(first.body.receipt)).body.acknowledged).toBe(0)
    expect((await ack(second.body.receipt)).body.acknowledged).toBe(1)
    expect(row(m.id).status).toBe('delivered')
  })

  it('reserves at most the cap', async () => {
    for (let i = 0; i < 12; i++) create(`capped message ${i}`)
    const r = await reserve()
    expect(r.body.count).toBe(10)
    const total = db().prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE status = 'pending'").get() as { n: number }
    expect(total.n).toBe(12)
    expect((await ack(r.body.receipt)).body.acknowledged).toBe(10)
  })
})

describe('refused requests touch no message state', () => {
  const HEX = 'a'.repeat(64)
  const cases: [string, () => Promise<Reply>][] = [
    ['the legacy empty {} body', () => call('POST', 'main-fixture', '{}')],
    ['malformed JSON', () => call('POST', 'main-fixture', '{protocol:2,')],
    ['protocol as a string', () => call('POST', 'main-fixture', JSON.stringify({ protocol: '2', action: 'reserve' }))],
    ['an extra key on reserve', () => call('POST', 'main-fixture', JSON.stringify({ protocol: 2, action: 'reserve', extra: 1 }))],
    ['a non-hex receipt', () => call('POST', 'main-fixture', JSON.stringify({ protocol: 2, action: 'ack', receipt: 'ABC' }))],
    ['an id beside a valid receipt', () => call('POST', 'main-fixture', JSON.stringify({ protocol: 2, action: 'ack', receipt: HEX, id: 1 }))],
    ['a query string on POST', () => reserve('?x=1')],
    ['a query string on GET', () => call('GET', 'main-fixture', undefined, '?x=1')],
    ['GET for a non-main agent', () => call('GET', 'some-peer')],
    ['POST for a non-main agent', () => call('POST', 'some-peer', JSON.stringify({ protocol: 2, action: 'reserve' }))],
  ]
  // readBodyOrRefuse answers 413 and destroys the request while the client may still be writing, so the
  // client sees either the 413 or the cut connection; both are the refusal. The row state is what matters.
  it('a body over 1024 bytes is refused (413 or a cut connection) and the pending row stays pending', async () => {
    const m = create('untouched by an oversize request')
    let outcome: string
    try {
      outcome = String((await call('POST', 'main-fixture', JSON.stringify({ protocol: 2, action: 'reserve', pad: 'x'.repeat(1100) }))).status)
    } catch (e: any) {
      outcome = e?.code ?? String(e?.message)
    }
    expect(['413', 'ECONNRESET', 'EPIPE']).toContain(outcome)
    expectPending(m.id)
  })

  for (const [label, run] of cases) {
    it(`${label} is refused and the pending row stays pending`, async () => {
      const m = create('untouched by a refused request')
      const r = await run()
      expect(r.status).toBeGreaterThanOrEqual(400)
      expect(r.body).toHaveProperty('error')
      expectPending(m.id)
    })
  }
})

// B1 (#3355 review): the signed delivery is counted at the ACK, so a signed owner row whose lease lapsed is still
// owner voice on the next reservation. It must then say that it was handed out once already.
describe('a signed owner-voice row reserved again after its lease lapsed', () => {
  const cases = [
    ['telegram-coordinator', 'INBOUND MESSAGE NOTICE'],
    ['desktop-companion', 'OWNER MESSAGE NOTICE'],
  ] as const
  for (const [from, notice] of cases) {
    it(`${from}: the first reservation is unmarked owner voice, the second is owner voice marked as a redelivery`, async () => {
      mkdirSync(join(TMP, 'store'), { recursive: true })
      const m = dbm.createAgentMessage(from, 'main-fixture', 'send the offer to the customer once')
      expect(m.inbound_sig).toMatch(HEX64)

      const first = await reserve()
      reserveOk(first.body)
      expect(first.body.text).toContain(notice)
      expect(first.body.text).toContain('send the offer to the customer once')
      expect(first.body.text).not.toContain(OWNER_REDELIVERY_NOTE)

      vi.setSystemTime(T0.getTime() + 31_000)
      const second = await reserve()
      reserveOk(second.body)
      expect(second.body.text).toContain(notice)
      const note = second.body.text.indexOf(OWNER_REDELIVERY_NOTE)
      expect(note).toBeGreaterThan(-1)
      expect(note).toBeLessThan(second.body.text.indexOf('send the offer to the customer once'))

      expect((await ack(second.body.receipt)).body.acknowledged).toBe(1)
      expect(row(m.id).status).toBe('delivered')
    })
  }
})
