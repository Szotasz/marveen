// Promise log v1: the HTTP contract of /api/promises (src/web/routes/promises.ts).
//
// Every request below runs the REAL gate (auth-gate.ts gateRequest, with an injected
// token resolver) and then the REAL route, against a real in-memory SQLite database:
// what src/web.ts does for that request, minus the socket and the other routes. So a
// 403 "agent-token-scope" is the gate's own, a request that "reaches the route" got
// there through the real allowlist, and every "nothing was written" is read back
// from the table. Credentials are generated here; nothing installed is read.
import { describe, it, expect, beforeAll, beforeEach, onTestFinished, vi } from 'vitest'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import type { PromiseRow } from '../promises.js'
import type { RouteContext } from '../web/routes/types.js'
import type { AuthResult } from '../web/auth-gate.js'

// The id of a promise is randomUUID().slice(0, 8) (src/promises.ts). One test needs a
// collision, so the sequence can be scripted; with an empty script this is the real
// function and every other test is unaffected.
const uuidScript = { queue: [] as string[], calls: 0 }
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>()
  return {
    ...real,
    randomUUID: () => {
      uuidScript.calls++
      return uuidScript.queue.length > 0 ? uuidScript.queue.shift()! : real.randomUUID()
    },
  }
})

// createAgentMessage signs each row with store/.inbound-sig-key, creating it when it
// is missing. No test may create that key in the checkout.
vi.mock('../inbound-sig.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../inbound-sig.js')>()
  return { ...real, ensureInboundSigKey: () => null }
})

// The colleague row of the principal matrix. resolveColleagueSession re-checks the
// account behind a cookie in store/colleague-accounts.json: this stands in for that
// one account, and every other lookup is the real one.
const colleague = { username: 'promises-colleague', person: 'Kolléga Anna', generation: 4 }
vi.mock('../web/colleague-accounts.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/colleague-accounts.js')>()
  return {
    ...real,
    liveColleagueAccount: (username: string, generation: number, path?: string) =>
      username === colleague.username && generation === colleague.generation
        ? { username, person: colleague.person, passwordHash: 'not-a-real-hash', disabled: false, generation, createdAt: 1, updatedAt: 1 }
        : real.liveColleagueAccount(username, generation, path),
  }
})

const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { gateRequest, SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')
const { tryHandlePromises } = await import('../web/routes/promises.js')
const domain = await import('../promises.js')
const { createSession } = await import('../web/auth-sessions.js')
const { createDeviceKey } = await import('../web/auth-device-keys.js')
const { createColleagueSession, COLLEAGUE_COOKIE_NAME } = await import('../web/colleague-sessions.js')

// ---- credentials (all generated here) ------------------------------------------

const MAIN_TOKEN = `fake-shared-${randomBytes(24).toString('hex')}`
const agentTokens = new Map<string, string>()
const resolveAgentToken = (token: string): string | null => agentTokens.get(token) ?? null

type Credential =
  | { kind: 'main' }                       // the shared dashboard token
  | { kind: 'agent'; agent: string }       // a sub-agent's own per-agent token
  | { kind: 'session'; cookie: string }    // the owner's browser session
  | { kind: 'approver'; cookie: string }   // an approver's browser session
  | { kind: 'colleague'; cookie: string }  // a colleague board login
  | { kind: 'device'; key: string }        // a device key
  | { kind: 'none' }                       // no credential at all

function agentToken(agent: string): string {
  let token = [...agentTokens.entries()].find(([, name]) => name === agent)?.[0]
  if (!token) {
    token = `fake-agent-${agent}-${randomBytes(24).toString('hex')}`
    agentTokens.set(token, agent)
  }
  return token
}

/** A real browser session on a real dashboard_users row (the password hash is a dummy; nothing logs in here). */
function sessionCookie(username: string, role: 'owner' | 'approver' = 'owner'): string {
  const user = createDashboardUser(username, '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5', role)
  // An approver's session resolves only while the login's second factor is on.
  if (role === 'approver') getDb().prepare('UPDATE dashboard_users SET totp_enabled = 1 WHERE id = ?').run(user.id)
  return createSession({ userId: user.id, username: user.username })
}

// ---- request / response plumbing ------------------------------------------------

type Headers = Record<string, string | string[] | undefined>

interface Out { status: number; headers: Record<string, string>; text: string; ended: boolean }

function mkRes(): { res: http.ServerResponse; out: Out } {
  const out: Out = { status: 0, headers: {}, text: '', ended: false }
  const res = {
    writeHead(status: number, headers?: Record<string, string | number | readonly string[]>) {
      out.status = status
      for (const [name, value] of Object.entries(headers ?? {})) {
        out.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
      }
      return res
    },
    setHeader(name: string, value: string) { out.headers[name.toLowerCase()] = value; return res },
    getHeader(name: string) { return out.headers[name.toLowerCase()] },
    removeHeader(name: string) { delete out.headers[name.toLowerCase()] },
    end(data?: string | Buffer) {
      out.ended = true
      if (data !== undefined) out.text += data.toString()
    },
  } as unknown as http.ServerResponse
  return { res, out }
}

function mkReq(method: string, target: string, headers: Headers, body?: string | Buffer): http.IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)]
  const req = Readable.from(chunks) as unknown as http.IncomingMessage
  Object.assign(req, { headers, method, url: target })
  return req
}

/** ctx.auth exactly as src/web.ts builds it from the principal the gate resolved. */
function ctxAuthOf(auth: AuthResult): RouteContext['auth'] {
  switch (auth.kind) {
    case 'token': return { kind: 'token', agent: auth.agent, ...(auth.tokenAgent ? { tokenAgent: auth.tokenAgent } : {}) }
    case 'device': return { kind: 'device', device: auth.device, deviceId: auth.deviceId, scope: auth.scope }
    case 'session': return { kind: 'session', user: auth.user }
    case 'federation': return { kind: 'federation', peer: auth.peer }
    case 'setup': return { kind: 'setup' }
    case 'colleague': return { kind: 'colleague', colleague: auth.colleague, person: auth.person }
    case 'approver': return { kind: 'approver', user: auth.user }
    default: return undefined
  }
}

interface Answer extends Out { json: any; handled: boolean; principal: AuthResult | null }

const toAnswer = (out: Out, handled: boolean, principal: AuthResult | null): Answer => {
  let json: unknown
  try { json = JSON.parse(out.text) } catch { /* a non-JSON body: the dispatcher's 404 text */ }
  return { ...out, json, handled, principal }
}

/** The real gate, then the real route, on an already built request and response. */
async function run(req: http.IncomingMessage, res: http.ServerResponse, out: Out, method: string, target: string): Promise<Answer> {
  const url = new URL(target, 'http://127.0.0.1')
  const path = url.pathname
  const principal = await gateRequest(req, res, url, path, method, {
    dashboardToken: MAIN_TOKEN, resolveAgentToken, mainAgentId: MAIN_AGENT_ID,
  })
  let handled = true
  if (principal !== null) {
    const routeCtx: RouteContext = { req, res, path, method, url, fedPeer: principal.kind === 'federation' ? principal.peer : null, auth: ctxAuthOf(principal) }
    handled = await tryHandlePromises(routeCtx)
    if (!handled) { res.writeHead(404); res.end('Not found') } // where the dispatcher in web.ts falls through
  }
  return toAnswer(out, handled, principal)
}

function headersFor(cred: Credential, extra: Headers = {}): Headers {
  const headers: Headers = {}
  switch (cred.kind) {
    case 'main': headers.authorization = `Bearer ${MAIN_TOKEN}`; break
    case 'agent': headers.authorization = `Bearer ${agentToken(cred.agent)}`; break
    case 'session':
    case 'approver': headers.cookie = `${SESSION_COOKIE_NAME}=${cred.cookie}`; break
    case 'colleague': headers.cookie = `${COLLEAGUE_COOKIE_NAME}=${cred.cookie}`; break
    case 'device': headers.authorization = `Bearer ${cred.key}`; break
    case 'none': break
  }
  return { ...headers, ...extra }
}

const rawBody = (body: unknown): string | Buffer | undefined =>
  body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)

/** One request through the real gate and the real route. `body` is an object (sent as JSON), or a raw string/Buffer. */
async function call(method: string, target: string, cred: Credential, body?: unknown, extra: Headers = {}): Promise<Answer> {
  const { res, out } = mkRes()
  const req = mkReq(method, target, headersFor(cred, extra), rawBody(body))
  return run(req, res, out, method, target)
}

/** The real route with a principal handed to it as web.ts would: for kinds the gate cannot resolve on THIS path. */
async function callAs(method: string, target: string, auth: RouteContext['auth'], body?: unknown, extra: Headers = {}): Promise<Answer> {
  const { res, out } = mkRes()
  const req = mkReq(method, target, extra, rawBody(body))
  const url = new URL(target, 'http://127.0.0.1')
  const handled = await tryHandlePromises({ req, res, path: url.pathname, method, url, fedPeer: null, auth })
  if (!handled) { res.writeHead(404); res.end('Not found') }
  return toAnswer(out, handled, null)
}

/** Runs a request that is expected to THROW past the route (to web.ts's 500 handler): nothing may have been answered. */
async function callExpectingThrow(method: string, target: string, cred: Credential, body?: unknown): Promise<{ thrown: unknown; out: Out }> {
  const { res, out } = mkRes()
  const req = mkReq(method, target, headersFor(cred), rawBody(body))
  let thrown: unknown = undefined
  try {
    await run(req, res, out, method, target)
  } catch (err) {
    thrown = err
  }
  return { thrown, out }
}

// ---- table access ------------------------------------------------------------------

const rows = (): PromiseRow[] => getDb().prepare('SELECT * FROM promises ORDER BY rowid').all() as PromiseRow[]
const rowCount = (): number => (getDb().prepare('SELECT count(*) AS n FROM promises').get() as { n: number }).n
const row = (id: string): PromiseRow => getDb().prepare('SELECT * FROM promises WHERE id = ?').get(id) as PromiseRow
const kanbanCards = (): unknown[] => getDb().prepare('SELECT * FROM kanban_cards ORDER BY id').all()

const VALID = { to_whom: 'Dani', what: 'Send the weekly report', due_at: 1893456000 }
const closeBody = (status: unknown = 'done', close_reason: unknown = 'Delivered'): Record<string, unknown> => ({ status, close_reason })
const invalid = (field: string) => ({ error: 'Invalid promise request', field })
const PRINCIPAL_DENIED = { error: 'Promise access is not allowed for this principal', rule: 'promise-principal' }

const asAgent = (agent: string): Credential => ({ kind: 'agent', agent })
const MAIN: Credential = { kind: 'main' }

async function post(cred: Credential, overrides: Record<string, unknown> = {}, headers: Headers = {}): Promise<PromiseRow> {
  const r = await call('POST', '/api/promises', cred, { ...VALID, ...overrides }, headers)
  expect(r.status, JSON.stringify(r.json)).toBe(201)
  return r.json.promise as PromiseRow
}
const put = (id: string, cred: Credential, body: unknown = closeBody(), headers: Headers = {}) =>
  call('PUT', `/api/promises/${id}`, cred, body, headers)

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  getDb().exec('DELETE FROM promises')
  uuidScript.queue.length = 0
  uuidScript.calls = 0
})

describe('POST /api/promises', () => {
  it('post_uses_authenticated_caller_and_ignores_spoofed_identity', async () => {
    const before = Math.floor(Date.now() / 1000)
    // agent-a's OWN credential; everything else in the request names agent-b
    const r = await call('POST', '/api/promises', asAgent('agent-a'), {
      to_whom: '  Dani  \n',
      what: '  Send the weekly report\n    keep this line  ',
      due_at: 1893456000,
      card_id: 'Card_1-a',
      agent: 'agent-b', agent_id: 'agent-b', from: 'agent-b',
    }, { 'x-agent-id': 'agent-b' })
    const after = Math.floor(Date.now() / 1000)

    expect(r.status, JSON.stringify(r.json)).toBe(201)
    expect(r.handled).toBe(true)
    const p = r.json.promise
    expect(p.id).toMatch(/^[0-9a-f]{8}$/)
    expect(p).toEqual({
      id: p.id,
      agent: 'agent-a',
      to_whom: 'Dani',
      what: 'Send the weekly report\n    keep this line',
      due_at: 1893456000,
      card_id: 'Card_1-a',
      status: 'open',
      close_reason: null,
      nudged_at: null,
      escalated_at: null,
      created_at: p.created_at,
      updated_at: p.updated_at,
    })
    // Server timestamps: integers, one reading for both, from the clock around the call.
    expect(Number.isInteger(p.created_at)).toBe(true)
    expect(p.updated_at).toBe(p.created_at)
    expect(p.created_at).toBeGreaterThanOrEqual(before)
    expect(p.created_at).toBeLessThanOrEqual(after)
    // and the answer is the stored row
    expect(rows()).toEqual([p])

    // A per-agent credential wins even where the header DID get through as
    // ctx.auth.agent (handed to the route as web.ts would build it): the row is
    // still agent-a's, and the misleading header does not block its own close.
    const spoofed: RouteContext['auth'] = { kind: 'token', agent: 'agent-b', tokenAgent: 'agent-a' }
    const own = await callAs('PUT', `/api/promises/${p.id}`, spoofed, closeBody('withdrawn', 'own call'), { 'x-agent-id': 'agent-b' })
    expect(own.status, JSON.stringify(own.json)).toBe(200)
    expect(own.json.promise).toEqual({ ...p, status: 'withdrawn', close_reason: 'own call', updated_at: own.json.promise.updated_at })
    expect(row(p.id).agent).toBe('agent-a')
  })

  it('post_accepts_deadlines_at_or_after_the_grace_and_optional_card_reference', async () => {
    const cardsBefore = kanbanCards()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1900000123 * 1000)
    onTestFinished(() => clock.mockRestore())
    const now = Math.floor(Date.now() / 1000)
    const longCard = 'Az09_-'.repeat(10) + 'Az09' // exactly 64 characters, mixed case
    expect(longCard).toHaveLength(64)
    const cases: Array<[string, Record<string, unknown>, number, string | null]> = [
      ['a deadline one second inside the grace, no card', { due_at: now - 59 }, now - 59, null],
      ['the inclusive grace edge, now-60', { due_at: now - 60 }, now - 60, null],
      ['an explicit null card, a fresh deadline', { due_at: now + 1, card_id: null }, now + 1, null],
      ['a future deadline, a card that does not exist', { due_at: now + 3600, card_id: 'no-such-card_9' }, now + 3600, 'no-such-card_9'],
      ['the last representable second, a one-character card', { due_at: 253402300799, card_id: 'A' }, 253402300799, 'A'],
      ['a 64-character card id with its case kept', { due_at: now + 2, card_id: longCard }, now + 2, longCard],
    ]
    for (const [why, overrides, dueAt, cardId] of cases) {
      const r = await call('POST', '/api/promises', asAgent('agent-a'), { ...VALID, ...overrides })
      expect(r.status, why).toBe(201)
      expect(r.json.promise.due_at, why).toBe(dueAt)
      expect(r.json.promise.card_id, why).toBe(cardId)
      expect(row(r.json.promise.id), why).toEqual(r.json.promise)
      expect(Object.keys(r.json), why).toEqual(['promise'])
    }
    expect(rowCount()).toBe(cases.length)

    // A loose reference: nothing was read from or written to the board.
    expect(kanbanCards()).toEqual(cardsBefore)
  })

  it('post_rejects_an_already_overdue_deadline_with_no_writes', async () => {
    // The server clock, frozen: the grace is measured against now, and the exact
    // edge has to be deterministic. Restored so no other test sees a stopped clock.
    const now = 1900000123
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
    try {
      const bad: Array<[string, number]> = [
        ['one second past the grace', now - 61],
        ['a day overdue', now - 86400],
        ['epoch zero', 0],
        ['the first second', 1],
        ['an ancient deadline', 1000],
      ]
      for (const [why, dueAt] of bad) {
        const count = rowCount()
        const r = await call('POST', '/api/promises', asAgent('agent-a'), { ...VALID, due_at: dueAt })
        expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid('due_at') })
        expect(rowCount(), why).toBe(count)
      }
      expect(rowCount()).toBe(0)
    } finally {
      clock.mockRestore()
    }
  })

  it('post_validates_payload_without_writes', async () => {
    const E2 = 'é' // two bytes in UTF-8
    const E3 = '汉' // three bytes
    const bad: Array<[string, unknown, string]> = [
      // missing
      ['missing to_whom', { what: 'x', due_at: 1 }, 'to_whom'],
      ['missing what', { to_whom: 'Dani', due_at: 1 }, 'what'],
      ['missing due_at', { to_whom: 'Dani', what: 'x' }, 'due_at'],
      // wrong type
      ['to_whom is a number', { ...VALID, to_whom: 5 }, 'to_whom'],
      ['to_whom is null', { ...VALID, to_whom: null }, 'to_whom'],
      ['to_whom is an array', { ...VALID, to_whom: ['Dani'] }, 'to_whom'],
      ['to_whom is an object', { ...VALID, to_whom: { name: 'Dani' } }, 'to_whom'],
      ['what is a boolean', { ...VALID, what: true }, 'what'],
      ['what is an empty array', { ...VALID, what: [] }, 'what'],
      // blank once trimmed
      ['blank to_whom', { ...VALID, to_whom: ' \t\n ' }, 'to_whom'],
      ['blank what', { ...VALID, what: '\n\t ' }, 'what'],
      ['to_whom is only non-breaking and ideographic spaces', { ...VALID, to_whom: '  　' }, 'to_whom'],
      // NUL
      ['NUL inside to_whom', { ...VALID, to_whom: 'Da\u0000ni' }, 'to_whom'],
      ['NUL at the end of what', { ...VALID, what: 'the report\u0000' }, 'what'],
      ['what is a single NUL', { ...VALID, what: '\u0000' }, 'what'],
      // over the limit, ASCII and multibyte
      ['to_whom of 257 bytes', { ...VALID, to_whom: 'a'.repeat(257) }, 'to_whom'],
      ['to_whom of 129 two-byte characters (258 bytes)', { ...VALID, to_whom: E2.repeat(129) }, 'to_whom'],
      ['what of 8193 bytes', { ...VALID, what: 'a'.repeat(8193) }, 'what'],
      ['what of 4097 two-byte characters (8194 bytes)', { ...VALID, what: E2.repeat(4097) }, 'what'],
      ['what of 2731 three-byte characters (8193 bytes)', { ...VALID, what: E3.repeat(2731) }, 'what'],
      // the limit is measured after the trim, so padding is free but a long core is not
      ['to_whom of 300 bytes inside padding', { ...VALID, to_whom: `  ${'a'.repeat(300)}  ` }, 'to_whom'],
      // due_at: anything but a JSON number of whole seconds inside [0, 253402300799]
      ['due_at is a string of digits', { ...VALID, due_at: '1893456000' }, 'due_at'],
      ['due_at is an ISO date', { ...VALID, due_at: '2030-01-01T00:00:00Z' }, 'due_at'],
      ['due_at is natural language', { ...VALID, due_at: 'tomorrow noon' }, 'due_at'],
      ['due_at is an empty string', { ...VALID, due_at: '' }, 'due_at'],
      ['due_at is null', { ...VALID, due_at: null }, 'due_at'],
      ['due_at is a boolean', { ...VALID, due_at: true }, 'due_at'],
      ['due_at is an array', { ...VALID, due_at: [1893456000] }, 'due_at'],
      ['due_at is an object', { ...VALID, due_at: { seconds: 1893456000 } }, 'due_at'],
      ['due_at is fractional', { ...VALID, due_at: 1893456000.5 }, 'due_at'],
      ['due_at is fractional, written as an exponent', { ...VALID, due_at: 1.5e9 + 0.25 }, 'due_at'],
      ['due_at is negative', { ...VALID, due_at: -1 }, 'due_at'],
      ['due_at is one past the range', { ...VALID, due_at: 253402300800 }, 'due_at'],
      ['due_at is past the safe integers', { ...VALID, due_at: 2 ** 53 }, 'due_at'],
      ['due_at is in milliseconds', { ...VALID, due_at: 1893456000000 }, 'due_at'],
      ['due_at is a date in milliseconds', { ...VALID, due_at: 1767225600000 }, 'due_at'],
      // card_id: absent or null, else exactly /^[A-Za-z0-9_-]{1,64}$/
      ['card_id is an empty string', { ...VALID, card_id: '' }, 'card_id'],
      ['card_id has a space', { ...VALID, card_id: 'ab cd' }, 'card_id'],
      ['card_id has 65 characters', { ...VALID, card_id: 'a'.repeat(65) }, 'card_id'],
      ['card_id has a slash', { ...VALID, card_id: 'ab/cd' }, 'card_id'],
      ['card_id has a dot', { ...VALID, card_id: 'ab.cd' }, 'card_id'],
      ['card_id has a newline', { ...VALID, card_id: 'ab\ncd' }, 'card_id'],
      ['card_id has a NUL', { ...VALID, card_id: 'ab\u0000' }, 'card_id'],
      ['card_id is padded (it is never trimmed)', { ...VALID, card_id: ' abcd ' }, 'card_id'],
      ['card_id is a number', { ...VALID, card_id: 12 }, 'card_id'],
      ['card_id is an array', { ...VALID, card_id: ['abcd'] }, 'card_id'],
      ['card_id is an empty object', { ...VALID, card_id: {} }, 'card_id'],
      // unknown members: no column is silently writable from the request
      ['unknown member foo', { ...VALID, foo: 'bar' }, 'foo'],
      ['caller-supplied id', { ...VALID, id: 'abcdef12' }, 'id'],
      ['creation status', { ...VALID, status: 'done' }, 'status'],
      ['creation close_reason', { ...VALID, close_reason: 'x' }, 'close_reason'],
      ['creation timestamp', { ...VALID, created_at: 1 }, 'created_at'],
      ['update timestamp', { ...VALID, updated_at: 1 }, 'updated_at'],
      ['reminder marker nudged_at', { ...VALID, nudged_at: 1 }, 'nudged_at'],
      ['reminder marker escalated_at', { ...VALID, escalated_at: 1 }, 'escalated_at'],
      ['a member named like the prototype', JSON.parse('{"to_whom":"Dani","what":"x","due_at":1,"__proto__":{"polluted":true}}'), '__proto__'],
    ]
    for (const [why, body, field] of bad) {
      const count = rowCount()
      const r = await call('POST', '/api/promises', asAgent('agent-a'), body)
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid(field) })
      expect(rowCount(), why).toBe(count)
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // A body that is empty, not JSON, or not an object: field "body".
    const raw: Array<[string, string]> = [
      ['an empty body', ''],
      ['whitespace only', '  \n '],
      ['an object cut off', '{"to_whom":"Dani","what":"x"'],
      ['trailing garbage', '{"to_whom":"Dani","what":"x","due_at":1}}'],
      ['not JSON at all', 'to_whom=Dani&what=x'],
      ['a byte-order mark before the object', '\uFEFF{"to_whom":"Dani","what":"x","due_at":1}'],
      ['an array of one object', '[{"to_whom":"Dani","what":"x","due_at":1}]'],
      ['an empty array', '[]'],
      ['null', 'null'],
      ['a string', '"promise"'],
      ['a number', '12'],
      ['true', 'true'],
    ]
    for (const [why, text] of raw) {
      const r = await call('POST', '/api/promises', asAgent('agent-a'), text)
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid('body') })
    }

    // The exact boundaries: AT the limit is accepted, the limit counts bytes rather than characters,
    // and it is applied to the trimmed text.
    const atLimit: Array<[string, Record<string, unknown>, 'to_whom' | 'what', number]> = [
      ['to_whom: 256 bytes of ASCII', { to_whom: 'a'.repeat(256) }, 'to_whom', 256],
      ['to_whom: 128 two-byte characters = 256 bytes', { to_whom: E2.repeat(128) }, 'to_whom', 256],
      ['to_whom: 85 three-byte characters + 1 byte = 256 bytes', { to_whom: E3.repeat(85) + 'a' }, 'to_whom', 256],
      ['what: 8192 bytes of ASCII', { what: 'a'.repeat(8192) }, 'what', 8192],
      ['what: 4096 two-byte characters = 8192 bytes', { what: E2.repeat(4096) }, 'what', 8192],
      ['what: 2730 three-byte characters + 2 bytes = 8192 bytes', { what: E3.repeat(2730) + 'ab' }, 'what', 8192],
    ]
    for (const [why, overrides, field, limit] of atLimit) {
      const r = await call('POST', '/api/promises', asAgent('agent-a'), { ...VALID, ...overrides })
      expect(r.status, why).toBe(201)
      expect(Buffer.byteLength(r.json.promise[field], 'utf8'), why).toBe(limit)
      expect(row(r.json.promise.id), why).toEqual(r.json.promise)
    }
    expect(rowCount()).toBe(atLimit.length)
    const padded = await call('POST', '/api/promises', asAgent('agent-a'), { ...VALID, to_whom: `\n  ${'b'.repeat(256)} \t` })
    expect(padded.status, JSON.stringify(padded.json)).toBe(201)
    expect(padded.json.promise.to_whom).toBe('b'.repeat(256))
  })

  it('post_retries_only_a_primary_key_id_collision', async () => {
    const uuid = (head: string) => `${head}-0000-4000-8000-000000000000`
    const holder = getDb().prepare(`INSERT INTO promises (id, agent, to_whom, what, due_at, created_at, updated_at) VALUES (?, 'agent-b', 'Alex', 'already holds this id', 1, 1, 1)`)
    holder.run('deadbeef')

    // The first id drawn is taken: one more draw, and the promise is agent-a's under the second id.
    uuidScript.queue.push(uuid('deadbeef'), uuid('cafe0002'))
    const r = await call('POST', '/api/promises', asAgent('agent-a'), VALID)
    expect(r.status, JSON.stringify(r.json)).toBe(201)
    expect(uuidScript.calls).toBe(2)
    expect(r.json.promise.id).toBe('cafe0002')
    expect(rows().map((p) => [p.id, p.agent])).toEqual([['deadbeef', 'agent-b'], ['cafe0002', 'agent-a']])

    // Five draws, five collisions: the fifth id is the last try, and its error is thrown -- never swallowed.
    const taken = ['0000000a', '0000000b', '0000000c', '0000000d', '0000000e']
    for (const id of taken) holder.run(id)
    uuidScript.queue.push(...taken.map(uuid))
    const five = await callExpectingThrow('POST', '/api/promises', asAgent('agent-a'), VALID)
    expect(uuidScript.calls).toBe(2 + taken.length)
    expect((five.thrown as { code?: string }).code).toBe('SQLITE_CONSTRAINT_PRIMARYKEY')
    expect((five.thrown as Error).message).toBe('UNIQUE constraint failed: promises.id')
    expect(five.out.ended).toBe(false) // this route answered nothing: web.ts's error handler owns it
    expect(rowCount()).toBe(2 + taken.length)

    // Any OTHER SQLite failure is exactly that: thrown at once, no retry, never a validation 400.
    getDb().exec(`CREATE TRIGGER promises_refuse_insert BEFORE INSERT ON promises BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)
    try {
      const other = await callExpectingThrow('POST', '/api/promises', asAgent('agent-a'), VALID)
      expect((other.thrown as Error).message).toBe('disk I/O error')
      expect(uuidScript.calls).toBe(2 + taken.length + 1)
      expect(other.out.ended).toBe(false)
      expect(rowCount()).toBe(2 + taken.length)
    } finally {
      getDb().exec('DROP TRIGGER promises_refuse_insert')
    }
  })

  it('body_limit_and_interrupted_body_keep_the_helper_answers', async () => {
    // 65 536 bytes: read in full (and then judged on its fields, so the oversized `what` is a 400).
    // The deadline is a stable future one, so the answer isolates the `what` rule, not the grace.
    const due = 1893456000
    const shell = JSON.stringify({ to_whom: 'Dani', what: '', due_at: due })
    const fits = JSON.stringify({ to_whom: 'Dani', what: 'x'.repeat(65536 - Buffer.byteLength(shell)), due_at: due })
    expect(Buffer.byteLength(fits)).toBe(65536)
    const atLimit = await call('POST', '/api/promises', MAIN, fits)
    expect(atLimit.status).toBe(400)
    expect(atLimit.json).toEqual(invalid('what'))
    // ...one byte more: the body limit's own 413.
    const over = await call('POST', '/api/promises', MAIN, fits.replace('"what":"x', '"what":"xx'))
    expect(over.status).toBe(413)
    expect(over.json).toEqual({ error: 'Request body too large (max 65536 bytes)', code: 'body-too-large' })
    const huge = await call('POST', '/api/promises', MAIN, { to_whom: 'Dani', what: 'x'.repeat(70000), due_at: due })
    expect(huge.status).toBe(413)
    expect(rowCount()).toBe(0)

    // The body is cut short (the connection drops, or the socket errors): the helper's 400, nothing done.
    for (const how of ['destroy', 'error'] as const) {
      const { res, out } = mkRes()
      const req = new Readable({ read() { /* the "network" pushes below */ } }) as unknown as http.IncomingMessage
      Object.assign(req, { headers: headersFor(MAIN), method: 'POST', url: '/api/promises' })
      const pending = run(req, res, out, 'POST', '/api/promises')
      req.push(Buffer.from('{"to_whom":"Dani","what":"cut of'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (how === 'destroy') req.destroy()
      else req.emit('error', new Error('socket hang up'))
      const r = await pending
      expect({ how, status: r.status, json: r.json }).toEqual({ how, status: 400, json: { error: 'The request body did not arrive in full; nothing was done', code: 'incomplete-body' } })
    }
    expect(rowCount()).toBe(0)
  })

  it('a_sqlite_failure_is_thrown_to_the_server_handler_never_answered_as_a_client_error', async () => {
    const p = await post(asAgent('agent-a'))
    // The storage refuses the write after every field validated: not a 400, not a 409, not a silent 200.
    getDb().exec(`CREATE TRIGGER promises_refuse_close BEFORE UPDATE ON promises BEGIN SELECT RAISE(ABORT, 'database is locked'); END`)
    try {
      const r = await callExpectingThrow('PUT', `/api/promises/${p.id}`, asAgent('agent-a'), closeBody())
      expect((r.thrown as Error).message).toBe('database is locked')
      expect(r.out.ended).toBe(false)
      expect(rows()).toEqual([p]) // rolled back with the transaction
    } finally {
      getDb().exec('DROP TRIGGER promises_refuse_close')
    }
    // Storage back: the same close goes through, so nothing of the failed attempt lingered.
    const ok = await put(p.id, asAgent('agent-a'))
    expect(ok.status, JSON.stringify(ok.json)).toBe(200)
    expect(row(p.id)).toEqual(ok.json.promise)

    // A missing table is infrastructure too.
    getDb().exec('DROP TABLE promises')
    const gone = await callExpectingThrow('GET', '/api/promises', MAIN)
    expect((gone.thrown as Error).message).toMatch(/no such table: promises/)
    expect(gone.out.ended).toBe(false)
    initDatabase(':memory:') // a fresh database for the tests that follow
  })
})

describe('the shared dashboard token on the write lane', () => {
  it('shared_token_writes_only_as_main', async () => {
    // No header, a blank one, one naming the main agent (padded or not): all the main agent's.
    const accepted: Array<[string, Headers]> = [
      ['no X-Agent-Id header', {}],
      ['a blank X-Agent-Id header', { 'x-agent-id': '   ' }],
      ['an X-Agent-Id naming the main agent', { 'x-agent-id': MAIN_AGENT_ID }],
      ['an X-Agent-Id naming the main agent, padded', { 'x-agent-id': `  ${MAIN_AGENT_ID} \n` }],
      ['a duplicated X-Agent-Id whose first value is the main agent', { 'x-agent-id': [MAIN_AGENT_ID, 'agent-b'] }],
    ]
    for (const [why, headers] of accepted) {
      // ...and whatever the body claims: the three identity members are ignored, not trusted
      const r = await call('POST', '/api/promises', MAIN, { ...VALID, agent: 'agent-b', agent_id: 'agent-b', from: 'agent-b' }, headers)
      expect(r.status, why).toBe(201)
      expect(r.json.promise.agent, why).toBe(MAIN_AGENT_ID)
    }
    expect(rows().map((p) => p.agent)).toEqual(Array(accepted.length).fill(MAIN_AGENT_ID))
    expect(new Set(rows().map((p) => p.id)).size).toBe(accepted.length)

    // The credential decides, not the advisory name. ctx.auth.agent is where the gate copies an X-Agent-Id; a
    // shared-token principal that arrives there naming a sub-agent is still the main agent.
    const advisory: RouteContext['auth'] = { kind: 'token', agent: 'agent-b' }
    const d = await callAs('POST', '/api/promises', advisory, { ...VALID, agent: 'agent-b' })
    expect(d.status, JSON.stringify(d.json)).toBe(201)
    expect(d.json.promise.agent).toBe(MAIN_AGENT_ID)
    expect(rows().filter((p) => p.agent !== MAIN_AGENT_ID)).toEqual([])

    // A header naming ANY other agent: the shared token is refused, under either name nothing is filed.
    const warn = vi.spyOn((await import('../logger.js')).logger, 'warn').mockImplementation(() => undefined as never)
    try {
      const refused: Array<[string, Headers]> = [
        ['an X-Agent-Id naming a sub-agent', { 'x-agent-id': 'agent-b' }],
        ['the same, padded', { 'x-agent-id': '  agent-b  ' }],
        ['an X-Agent-Id naming an agent that is not in the roster', { 'x-agent-id': 'nincs-ilyen-agens-xyz' }],
        ['a name that merely starts like the main agent', { 'x-agent-id': `${MAIN_AGENT_ID}-2` }],
        ['a duplicated X-Agent-Id whose first value is a sub-agent', { 'x-agent-id': ['agent-b', MAIN_AGENT_ID] }],
      ]
      const count = rowCount()
      for (const [why, headers] of refused) {
        const r = await call('POST', '/api/promises', MAIN, VALID, headers)
        expect({ why, status: r.status, rule: r.json?.rule, agent: r.json?.agent, main_agent: r.json?.main_agent }, why)
          .toEqual({ why, status: 403, rule: 'agent-identity-binding', agent: MAIN_AGENT_ID, main_agent: MAIN_AGENT_ID })
        expect(String(r.json.error), why).toContain('own per-agent credential')
        expect(r.json.error, why).not.toContain(MAIN_TOKEN) // an answer never carries the credential
      }
      expect(rowCount()).toBe(count)

      // The same rule on a close: not on another promiser's row, yes on the main agent's own.
      const own = rows()[0]
      const foreign = await post(asAgent('agent-a'))
      const closeDenied = await put(foreign.id, MAIN, closeBody(), { 'x-agent-id': 'agent-b' })
      expect(closeDenied.status).toBe(403)
      expect(closeDenied.json.rule).toBe('agent-identity-binding')
      expect(row(foreign.id)).toEqual(foreign)
      const closeOk = await put(own.id, MAIN, closeBody('done', 'closed by the main agent'), { 'x-agent-id': ` ${MAIN_AGENT_ID}` })
      expect(closeOk.status, JSON.stringify(closeOk.json)).toBe(200)
      expect(row(own.id)).toEqual(closeOk.json.promise)
      expect(row(own.id).agent).toBe(MAIN_AGENT_ID)

      // Every refusal was logged exactly once -- with the agent and the rule, never a credential or the raw header.
      expect(warn).toHaveBeenCalledTimes(refused.length + 1)
      for (const args of warn.mock.calls) {
        const line = JSON.stringify(args, (_key, value: unknown) => (value instanceof Error ? value.message : value))
        expect(line).not.toContain(MAIN_TOKEN)
        expect(line).not.toContain('nincs-ilyen-agens-xyz')
        expect(line).not.toContain('fake-agent-')
      }
    } finally {
      warn.mockRestore()
    }
  })
})

describe('PUT /api/promises/:id', () => {
  it('put_other_agent_is_forbidden', async () => {
    const p = await post(asAgent('agent-a'), { card_id: 'abcd1234' })
    const before = rows()

    // agent-b's OWN credential, with a header and a body that both name agent-a
    const r = await put(p.id, asAgent('agent-b'), {
      status: 'done', close_reason: 'spoofed', agent: 'agent-a', agent_id: 'agent-a', from: 'agent-a',
    }, { 'x-agent-id': 'agent-a' })
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: expect.stringMatching(/^identity binding: .+ via \/api\/messages for anything else$/), rule: 'agent-identity-binding', agent: 'agent-b', main_agent: MAIN_AGENT_ID })
    expect(rows()).toEqual(before)

    // With nothing left to name agent-a: still another agent's row.
    const bare = await put(p.id, asAgent('agent-b'), closeBody())
    expect(bare.status).toBe(403)
    expect(bare.json.rule).toBe('agent-identity-binding')

    // The request is validated first, so a bad body never gets as far as the owner check.
    const malformed = await put(p.id, asAgent('agent-b'), { status: 'done' })
    expect(malformed.status).toBe(400)
    expect(malformed.json).toEqual(invalid('close_reason'))

    // The main agent has no override over another promiser's row either.
    const main = await put(p.id, MAIN, closeBody('done', 'the main agent says so'))
    expect(main.status).toBe(403)
    expect(main.json).toEqual({ error: expect.any(String), rule: 'agent-identity-binding', agent: MAIN_AGENT_ID, main_agent: MAIN_AGENT_ID })

    expect(rows()).toEqual(before)
  })

  it('put_requires_nonempty_reason', async () => {
    const p = await post(asAgent('agent-a'))
    const bad: Array<[string, unknown]> = [
      ['missing', { status: 'done' }],
      ['null', { status: 'done', close_reason: null }],
      ['a number', { status: 'done', close_reason: 5 }],
      ['a boolean', { status: 'done', close_reason: true }],
      ['an array', { status: 'done', close_reason: ['done'] }],
      ['an object', { status: 'done', close_reason: { text: 'done' } }],
      ['blank', { status: 'done', close_reason: ' \n\t ' }],
      ['only non-breaking spaces', { status: 'done', close_reason: '   ' }],
      ['a NUL inside', { status: 'done', close_reason: 'a\u0000b' }],
      ['a NUL alone', { status: 'done', close_reason: '\u0000' }],
      ['2001 bytes', { status: 'done', close_reason: 'a'.repeat(2001) }],
      ['1001 two-byte characters (2002 bytes)', { status: 'done', close_reason: 'é'.repeat(1001) }],
      ['667 three-byte characters (2001 bytes)', { status: 'done', close_reason: '汉'.repeat(667) }],
      ['2001 bytes once trimmed', { status: 'done', close_reason: `  ${'a'.repeat(2001)}  ` }],
    ]
    for (const [why, body] of bad) {
      const r = await put(p.id, asAgent('agent-a'), body)
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid('close_reason') })
      expect(row(p.id), why).toEqual(p) // still open, untouched
    }
    // The status is checked just as strictly: one of the two closing words, nothing else.
    for (const status of [undefined, null, 'open', 'DONE', 'Done', 'closed', 1, ['done'], { done: true }, '']) {
      const r = await put(p.id, asAgent('agent-a'), { status, close_reason: 'x' })
      expect({ status: String(status), json: r.json }).toEqual({ status: String(status), json: invalid('status') })
    }
    expect(row(p.id)).toEqual(p)

    // Exactly 2000 bytes -- two bytes per character, padded -- is a valid reason.
    const edge = await put(p.id, asAgent('agent-a'), closeBody('done', `\n${'é'.repeat(1000)} `))
    expect(edge.status, JSON.stringify(edge.json)).toBe(200)
    expect(edge.json.promise.close_reason).toBe('é'.repeat(1000))
  })

  it('put_accepts_only_its_own_fields', async () => {
    const p = await post(asAgent('agent-a'))
    // On PUT only the two close fields exist (plus the three identity fields, which are ignored): every other
    // member is unknown, whatever it is -- a creation field, a marker, a timestamp -- and nothing is written.
    const unknown: Array<[string, Record<string, unknown>, string]> = [
      ['to_whom', { ...closeBody(), to_whom: 'somebody else' }, 'to_whom'],
      ['what', { ...closeBody(), what: 'edited' }, 'what'],
      ['due_at', { ...closeBody(), due_at: 1 }, 'due_at'],
      ['card_id, even as null', { ...closeBody(), card_id: null }, 'card_id'],
      ['nudged_at', { ...closeBody(), nudged_at: 1 }, 'nudged_at'],
      ['escalated_at', { ...closeBody(), escalated_at: 1 }, 'escalated_at'],
      ['created_at', { ...closeBody(), created_at: 1 }, 'created_at'],
      ['updated_at', { ...closeBody(), updated_at: 1 }, 'updated_at'],
      ['id', { ...closeBody(), id: 'ffffffff' }, 'id'],
      ['anything else', { ...closeBody(), foo: 'bar' }, 'foo'],
    ]
    for (const [why, body, field] of unknown) {
      const r = await put(p.id, asAgent('agent-a'), body)
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid(field) })
      expect(row(p.id), why).toEqual(p)
    }
    // the three identity fields, in any type, are the exception: ignored
    const ignored = await put(p.id, asAgent('agent-a'), { ...closeBody(), agent: MAIN_AGENT_ID, agent_id: 'someone', from: 7 })
    expect(ignored.status, JSON.stringify(ignored.json)).toBe(200)
    expect(ignored.json.promise).toMatchObject({ agent: 'agent-a', status: 'done', close_reason: 'Delivered' })
  })

  it('put_closes_done_or_withdrawn', async () => {
    const done = await post(asAgent('agent-a'), { card_id: 'abcd1234' })
    const withdrawn = await post(asAgent('agent-a'), { due_at: 1893456789 })
    // A reminder was already queued for the first: a close keeps that marker.
    getDb().prepare('UPDATE promises SET nudged_at = ? WHERE id = ?').run(1893456005, done.id)
    const started = Math.floor(Date.now() / 1000)

    const r1 = await put(done.id, asAgent('agent-a'), closeBody('done', '  Shipped in release 2.1  '))
    expect(r1.status, JSON.stringify(r1.json)).toBe(200)
    expect(Object.keys(r1.json)).toEqual(['promise'])
    expect(r1.json.promise).toEqual({ ...done, nudged_at: 1893456005, status: 'done', close_reason: 'Shipped in release 2.1', updated_at: r1.json.promise.updated_at })

    const r2 = await put(withdrawn.id, asAgent('agent-a'), closeBody('withdrawn', '  Asked to drop it\n(no longer needed)  '))
    expect(r2.status, JSON.stringify(r2.json)).toBe(200)
    expect(r2.json.promise).toEqual({ ...withdrawn, status: 'withdrawn', close_reason: 'Asked to drop it\n(no longer needed)', updated_at: r2.json.promise.updated_at })

    for (const r of [r1, r2]) {
      const closed = r.json.promise as PromiseRow
      // the server's clock, whole seconds, not before the call
      expect(Number.isInteger(closed.updated_at)).toBe(true)
      expect(closed.updated_at).toBeGreaterThanOrEqual(started)
      // the answer is the stored row
      expect(row(closed.id)).toEqual(closed)
    }
    // created_at, the promiser, the deadline, the reference and the reminder marker are exactly what they were.
    expect(row(done.id)).toMatchObject({ created_at: done.created_at, agent: 'agent-a', due_at: done.due_at, card_id: 'abcd1234', nudged_at: 1893456005, escalated_at: null })
    expect(row(withdrawn.id)).toMatchObject({ created_at: withdrawn.created_at, agent: 'agent-a', due_at: withdrawn.due_at, card_id: null, nudged_at: null, escalated_at: null })
  })

  it('put_unknown_id_is_not_found', async () => {
    // Well-formed ids nobody holds: the per-agent caller gets past the gate and is told "not found".
    for (const id of ['0123abcd', 'ffffffff', '00000000']) {
      const r = await put(id, asAgent('agent-a'))
      expect({ id, status: r.status, json: r.json }, id).toEqual({ id, status: 404, json: { error: 'Promise not found' } })
    }
    expect(rowCount()).toBe(0)

    // One segment, but not an id. The gate's one-segment PUT pattern lets these through to this 400.
    const malformed = ['0123abc', '0123abcd0', '0123ABCD', 'ABCDEFGHIJ', '01234g', 'abcdef12%20', '0123abcd%20', '%30%31%32%33%61%62%63%64', '01234%C3%A9fd', '%200123abcd', '0123-abcd', '0123_abcd']
    for (const id of malformed) {
      const r = await put(id, asAgent('agent-a'))
      expect({ id, status: r.status, json: r.json }, id).toEqual({ id, status: 400, json: invalid('id') })
    }
    // The id is judged before the body is read: with no body at all it is still the id that is wrong.
    const noBody = await put('NOTANID', asAgent('agent-a'), '')
    expect(noBody.status).toBe(400)
    expect(noBody.json).toEqual(invalid('id'))
    expect(rowCount()).toBe(0)
  })

  it('put_is_idempotent_but_cannot_reclose_differently', async () => {
    const p = await post(asAgent('agent-a'))
    const clock = vi.spyOn(Date, 'now')
    try {
      const t0 = 1900000000
      clock.mockReturnValue(t0 * 1000)
      const first = await put(p.id, asAgent('agent-a'), closeBody('done', 'Delivered'))
      expect(first.status, JSON.stringify(first.json)).toBe(200)
      expect(first.json.promise).toEqual({ ...p, status: 'done', close_reason: 'Delivered', updated_at: t0 })

      // The very same close five minutes later: 200, the same row, the same updated_at.
      clock.mockReturnValue((t0 + 300) * 1000)
      const again = await put(p.id, asAgent('agent-a'), closeBody('done', '  Delivered \n'))
      expect(again.status, JSON.stringify(again.json)).toBe(200)
      expect(again.json).toEqual({ promise: first.json.promise })
      expect(row(p.id).updated_at).toBe(t0)

      // Anything else on a closed promise is a 409, and the row stays as the first close left it.
      const others: Array<[unknown, unknown]> = [
        ['done', 'Delivered, with a caveat'],
        ['withdrawn', 'Delivered'],
        ['withdrawn', 'Not needed after all'],
      ]
      for (const [status, close_reason] of others) {
        const why = `${String(status)} / ${String(close_reason)}`
        const r = await put(p.id, asAgent('agent-a'), closeBody(status, close_reason))
        expect({ why, status: r.status, json: r.json }).toEqual({ why, status: 409, json: { error: 'Promise already closed' } })
        expect(row(p.id)).toEqual(first.json.promise)
      }
    } finally {
      clock.mockRestore()
    }
  })
})

describe('GET /api/promises', () => {
  /** Same rule as the module: due_at, then created_at, then id. */
  const ordered = (...promises: PromiseRow[]): PromiseRow[] =>
    [...promises].sort((x, y) => x.due_at - y.due_at || x.created_at - y.created_at || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))

  /** A fixture row with the timestamps the test chooses, straight into the table. */
  function insert(p: { id: string; agent: string; due_at: number; created_at: number; status: PromiseRow['status'] }): PromiseRow {
    getDb().prepare(`
      INSERT INTO promises (id, agent, to_whom, what, due_at, card_id, status, close_reason, nudged_at, escalated_at, created_at, updated_at)
      VALUES (?, ?, 'someone', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(p.id, p.agent, `promise ${p.id}`, p.due_at, null, p.status, p.status === 'open' ? null : 'closed', null, null, p.created_at, p.created_at)
    return row(p.id)
  }

  it('get_applies_filters_and_stable_order', async () => {
    //  due  created  id        agent    status
    // 1000  5000     b0000000  agent-b  open
    // 2000  2000     90000000  agent-b  open     ┐ three rows tied on due_at AND created_at:
    // 2000  2000     c0000000  agent-a  open     │ only the id separates them
    // 2000  2000     d0000000  agent-a  open     ┘
    // 3000  1000     a0000000  agent-a  open
    //  500  9000     e0000000  agent-c  done
    // 4000   100     f0000000  agent-b  withdrawn
    const fixtures: Array<Parameters<typeof insert>[0]> = [
      { id: 'b0000000', agent: 'agent-b', due_at: 1000, created_at: 5000, status: 'open' },
      { id: '90000000', agent: 'agent-b', due_at: 2000, created_at: 2000, status: 'open' },
      { id: 'c0000000', agent: 'agent-a', due_at: 2000, created_at: 2000, status: 'open' },
      { id: 'd0000000', agent: 'agent-a', due_at: 2000, created_at: 2000, status: 'open' },
      { id: 'a0000000', agent: 'agent-a', due_at: 3000, created_at: 1000, status: 'open' },
      { id: 'e0000000', agent: 'agent-c', due_at: 500, created_at: 9000, status: 'done' },
      { id: 'f0000000', agent: 'agent-b', due_at: 4000, created_at: 100, status: 'withdrawn' },
    ]
    const stored = Object.fromEntries(fixtures.map((p) => [p.id, insert(p)])) as Record<string, PromiseRow>
    const inOrder = (...ids: string[]) => ids.map((id) => stored[id])
    const everyOpen = inOrder('b0000000', '90000000', 'c0000000', 'd0000000', 'a0000000')

    const cases: Array<[string, string, PromiseRow[]]> = [
      ['no filter: every open promise', '/api/promises', everyOpen],
      ['status=open is the default', '/api/promises?status=open', everyOpen],
      ['a bare question mark is no filter', '/api/promises?', everyOpen],
      ['agent only', '/api/promises?agent=agent-a', inOrder('c0000000', 'd0000000', 'a0000000')],
      ['another agent', '/api/promises?agent=agent-b', inOrder('b0000000', '90000000')],
      ['status=done', '/api/promises?status=done', inOrder('e0000000')],
      ['status=withdrawn', '/api/promises?status=withdrawn', inOrder('f0000000')],
      ['agent AND status', '/api/promises?agent=agent-b&status=open', inOrder('b0000000', '90000000')],
      ['the same two keys, the other order', '/api/promises?status=open&agent=agent-a', inOrder('c0000000', 'd0000000', 'a0000000')],
      ['agent whose only row is closed', '/api/promises?agent=agent-c&status=done', inOrder('e0000000')],
      ['agent AND status picking one closed row', '/api/promises?agent=agent-b&status=withdrawn', inOrder('f0000000')],
      ['an agent with no row in that status', '/api/promises?agent=agent-a&status=done', []],
      ['an agent with no promise at all', '/api/promises?agent=nobody', []],
      ['no row at all in that combination', '/api/promises?agent=nobody&status=withdrawn', []],
    ]
    for (const [why, target, expected] of cases) {
      const r = await call('GET', target, MAIN)
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 200, json: expected })
      // a bare JSON array of whole rows -- no envelope
      expect(r.text.startsWith('['), why).toBe(true)
      expect(r.headers['content-type'], why).toBe('application/json; charset=utf-8')
    }
    expect(rowCount()).toBe(7) // a read reads
  })

  it('get_pins_subagent_but_allows_owner_overview', async () => {
    const a1 = await post(asAgent('agent-a'))
    const a2 = await post(asAgent('agent-a'))
    const b1 = await post(asAgent('agent-b'))
    const m1 = await post(MAIN)
    const aDone = await post(asAgent('agent-a'))
    await put(aDone.id, asAgent('agent-a'), closeBody('done', 'finished'))
    const overview = ordered(a1, a2, b1, m1)
    const ofAgentA = ordered(a1, a2)

    // A per-agent credential is pinned to its own promises: with no filter, and naming itself.
    expect((await call('GET', '/api/promises', asAgent('agent-a'))).json).toEqual(ofAgentA)
    expect((await call('GET', '/api/promises?agent=agent-a', asAgent('agent-a'))).json).toEqual(ofAgentA)
    expect((await call('GET', '/api/promises?status=done', asAgent('agent-a'))).json).toEqual([row(aDone.id)])
    expect((await call('GET', '/api/promises?agent=agent-a&status=done', asAgent('agent-a'))).json).toEqual([row(aDone.id)])
    expect((await call('GET', '/api/promises', asAgent('agent-b'))).json).toEqual([b1])

    // ...and another name is refused, whoever it belongs to: another sub-agent, the main agent, or nobody.
    for (const other of ['agent-b', MAIN_AGENT_ID, 'nobody']) {
      const r = await call('GET', `/api/promises?agent=${other}`, asAgent('agent-a'))
      expect({ other, status: r.status, rule: r.json.rule, agent: r.json.agent, main_agent: r.json.main_agent }, other)
        .toEqual({ other, status: 403, rule: 'agent-identity-binding', agent: 'agent-a', main_agent: MAIN_AGENT_ID })
      expect(Array.isArray(r.json)).toBe(false)
    }

    // The shared credential and the owner's browser session see every agent, and may narrow.
    expect((await call('GET', '/api/promises', MAIN)).json).toEqual(overview)
    expect((await call('GET', '/api/promises?agent=agent-b', MAIN)).json).toEqual([b1])
    expect((await call('GET', `/api/promises?agent=${MAIN_AGENT_ID}`, MAIN)).json).toEqual([m1])
    const owner: Credential = { kind: 'session', cookie: sessionCookie('tulajdonos') }
    expect((await call('GET', '/api/promises', owner)).json).toEqual(overview)
    expect((await call('GET', '/api/promises?agent=agent-b', owner)).json).toEqual([b1])
    expect((await call('GET', '/api/promises?status=done', owner)).json).toEqual([row(aDone.id)])

    // A session's username is never an agent identity: an owner who happens to be named like an
    // agent is still the owner -- the whole fleet under GET, and no write at all.
    const sameName: Credential = { kind: 'session', cookie: sessionCookie('agent-b') }
    expect((await call('GET', '/api/promises', sameName)).json).toEqual(overview)
    expect((await call('GET', '/api/promises?agent=agent-a', sameName)).json).toEqual(ofAgentA)
    const write = await call('POST', '/api/promises', sameName, VALID)
    expect(write.status).toBe(403)
    expect(write.json).toEqual(PRINCIPAL_DENIED)
    expect(rowCount()).toBe(5)

    // A per-agent credential is pinned by its AUTHENTICATED name, whatever that name looks like. An agent whose id
    // has a character the free-form `agent` filter refuses (here a dot) still lists its own promises -- with the
    // filter left out, or naming itself -- and is still refused every other name.
    const dotted = asAgent('agent.x')
    const dx = await post(dotted)
    expect((await call('GET', '/api/promises', dotted)).json).toEqual([dx])
    expect((await call('GET', '/api/promises?agent=agent.x', dotted)).json).toEqual([dx])
    expect((await call('GET', '/api/promises?agent=agent.x&status=done', dotted)).json).toEqual([])
    for (const other of ['agent.y', 'agentx', MAIN_AGENT_ID]) {
      const r = await call('GET', `/api/promises?agent=${other}`, dotted)
      expect({ other, status: r.status, rule: r.json.rule }, other).toEqual({ other, status: 403, rule: 'agent-identity-binding' })
    }
    // ...while a caller that may choose is still held to the filter's rule.
    expect((await call('GET', '/api/promises?agent=agent.x', MAIN)).json).toEqual(invalid('agent'))
    expect(rowCount()).toBe(6)
  })

  it('get_rejects_invalid_queries', async () => {
    await post(asAgent('agent-a'))
    const bad: Array<[string, string, string]> = [
      ['an empty agent', '?agent=', 'agent'],
      ['an empty status', '?status=', 'status'],
      ['a repeated agent', '?agent=agent-a&agent=agent-a', 'agent'],
      ['a repeated status', '?status=open&status=done', 'status'],
      ['a repeated agent, one value empty', '?agent=agent-a&agent=', 'agent'],
      ['an unknown key', '?foo=1', 'foo'],
      ['an unknown key next to a good one', '?agent=agent-a&limit=5', 'limit'],
      ['an unknown key with an empty value', '?offset=', 'offset'],
      ['an empty key', '?=open', ''],
      ['agent in upper case', '?agent=Agent-A', 'agent'],
      ['agent with an upper-case first letter only', '?agent=Agent-a', 'agent'],
      ['agent in capitals only', '?agent=AGENT', 'agent'],
      ['agent that is one capital letter', '?agent=A', 'agent'],
      ['status with an upper-case first letter only', '?status=Open', 'status'],
      ['agent with a leading dash', '?agent=-agent', 'agent'],
      ['agent with an underscore', '?agent=agent_a', 'agent'],
      ['agent with a space', '?agent=agent%20a', 'agent'],
      ['agent with 65 characters', `?agent=${'a'.repeat(65)}`, 'agent'],
      ['agent with a slash', '?agent=agent/a', 'agent'],
      ['agent with padding', '?agent=%20agent-a', 'agent'],
      ['status in upper case', '?status=OPEN', 'status'],
      ['status "closed"', '?status=closed', 'status'],
      ['status "all"', '?status=all', 'status'],
      ['status 1', '?status=1', 'status'],
      ['status with trailing whitespace', '?status=open%20', 'status'],
      ['an unknown key beside an empty value', '?agent=&foo=1', 'foo'],
    ]
    for (const [why, query, field] of bad) {
      const r = await call('GET', `/api/promises${query}`, MAIN)
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid(field) })
    }
    // The same rules for a per-agent credential, on the queries that do not name another agent.
    const own: Array<[string, string, string]> = [
      ['an empty status', '?status=', 'status'],
      ['a repeated agent', '?agent=agent-a&agent=agent-a', 'agent'],
      ['a repeated status', '?status=open&status=done', 'status'],
      ['an unknown key', '?foo=1', 'foo'],
      ['an unknown key next to its own name', '?agent=agent-a&limit=5', 'limit'],
      ['status "closed"', '?status=closed', 'status'],
    ]
    for (const [why, query, field] of own) {
      const r = await call('GET', `/api/promises${query}`, asAgent('agent-a'))
      expect({ why, status: r.status, json: r.json }, why).toEqual({ why, status: 400, json: invalid(field) })
    }
    // For a per-agent credential the identity comes first: another agent's name is a 403, not a 400.
    const pinned = await call('GET', '/api/promises?agent=agent-z&foo=1', asAgent('agent-a'))
    expect(pinned.status).toBe(403)
    expect(pinned.json.rule).toBe('agent-identity-binding')
  })
})

describe('who may use /api/promises', () => {
  it('principal_matrix_is_enforced', async () => {
    const own = await post(asAgent('agent-a')) // a row that must not change below
    const before = rows()
    const writes: Array<[string, string, unknown]> = [
      ['POST', '/api/promises', VALID],
      ['PUT', `/api/promises/${own.id}`, closeBody('done', 'not yours')],
    ]
    const all: Array<[string, string, unknown]> = [['GET', '/api/promises', undefined], ...writes]

    // No principal at all: the gate's 401, on every method.
    for (const [method, target, body] of all) {
      const r = await call(method, target, { kind: 'none' }, body)
      expect({ method, status: r.status, json: r.json }).toEqual({ method, status: 401, json: { error: 'Unauthorized' } })
    }
    // ...and the route's own 401, should it ever be reached without a principal.
    for (const [method, target, body] of all) {
      const r = await callAs(method, target, undefined, body)
      expect({ method, status: r.status, json: r.json }).toEqual({ method, status: 401, json: { error: 'Unauthorized' } })
    }

    // The owner's browser session: no write, yes read.
    const owner: Credential = { kind: 'session', cookie: sessionCookie('tulajdonos-matrix') }
    for (const [method, target, body] of writes) {
      const r = await call(method, target, owner, body)
      expect({ method, status: r.status, json: r.json }).toEqual({ method, status: 403, json: PRINCIPAL_DENIED })
    }
    const read = await call('GET', '/api/promises', owner)
    expect({ status: read.status, json: read.json }).toEqual({ status: 200, json: before })

    // Every other kind the gate can resolve on this path: neither a write nor a read.
    const others: Array<[string, Credential]> = [
      ['a full device key', { kind: 'device', key: createDeviceKey('promises-phone', { scope: 'full' }).key }],
      ['an operator device key', { kind: 'device', key: createDeviceKey('promises-tablet', { scope: 'operator', expiresInDays: 1 }).key }],
      ['a colleague board login', { kind: 'colleague', cookie: createColleagueSession(colleague.username, colleague.generation) }],
      ['an approver login', { kind: 'approver', cookie: sessionCookie('jovahagyolo-matrix', 'approver') }],
    ]
    for (const [why, cred] of others) {
      for (const [method, target, body] of all) {
        const r = await call(method, target, cred, body)
        expect({ why, method, status: r.status, json: r.json }, `${why}: ${method}`).toEqual({ why, method, status: 403, json: PRINCIPAL_DENIED })
      }
    }

    // Kinds the gate cannot resolve on this path, handed to the route as web.ts builds them.
    const synthetic: Array<[string, RouteContext['auth']]> = [
      ['a federation peer', { kind: 'federation', peer: 'remote.example' }],
      ['a first-run setup session', { kind: 'setup' }],
      ['a messenger device key', { kind: 'device', device: 'hang-robot', deviceId: 901, scope: 'messenger' }],
      ['a companion device key', { kind: 'device', device: 'companion', deviceId: 902, scope: 'companion' }],
    ]
    for (const [why, auth] of synthetic) {
      for (const [method, target, body] of all) {
        const r = await callAs(method, target, auth, body)
        expect({ why, method, status: r.status, json: r.json }, `${why}: ${method}`).toEqual({ why, method, status: 403, json: PRINCIPAL_DENIED })
      }
    }
    // A messenger or companion key never gets that far in production: the gate's own scope check refuses it first.
    for (const scope of ['messenger', 'companion'] as const) {
      const r = await call('POST', '/api/promises', { kind: 'device', key: createDeviceKey(`promises-${scope}`, { scope, expiresInDays: 1 }).key }, VALID)
      expect({ scope, status: r.status, rule: r.json?.rule }).toEqual({ scope, status: 403, rule: 'device-key-scope' })
    }

    // Through all of that: nothing was written, nothing changed.
    expect(rows()).toEqual(before)
  })
})

describe('the sub-agent allowlist and the method surface', () => {
  it('promise_allowlist_is_narrow', async () => {
    const a = asAgent('agent-a')
    const own = await post(a)

    // Exactly which (method, path) pairs a per-agent token reaches the route on, and what the route answers.
    const reached: Array<[string, string, unknown, number, unknown]> = [
      ['GET', '/api/promises', undefined, 200, [own]],
      ['POST', '/api/promises', VALID, 201, { promise: expect.any(Object) }],
      ['PUT', `/api/promises/${own.id}`, closeBody(), 200, { promise: expect.any(Object) }],
      // a well-formed id nobody holds: the route's 404 (the generic rowOwner binding would answer 403)
      ['PUT', '/api/promises/0123abcd', closeBody(), 404, { error: 'Promise not found' }],
      // a malformed id: the route's 400. The one-segment gate pattern lets it through on purpose.
      ['PUT', '/api/promises/NOTANID', closeBody(), 400, invalid('id')],
      // another agent's name in the query: decided by the route, not by a generic binding
      ['GET', '/api/promises?agent=agent-b', undefined, 403, { error: expect.any(String), rule: 'agent-identity-binding', agent: 'agent-a', main_agent: MAIN_AGENT_ID }],
    ]
    for (const [method, target, body, status, json] of reached) {
      const r = await call(method, target, a, body)
      expect({ why: `${method} ${target}`, status: r.status, json: r.json }, `${method} ${target}`).toEqual({ why: `${method} ${target}`, status, json })
    }
    const untouched = rows()

    // Everything else on or under /api/promises is outside the scope: the gate's own 403, and nothing is written.
    const outside: Array<[string, string]> = [
      ['DELETE', '/api/promises'], ['PATCH', '/api/promises'], ['PUT', '/api/promises'],
      ['GET', '/api/promises/0123abcd'], ['POST', '/api/promises/0123abcd'], ['DELETE', '/api/promises/0123abcd'], ['PATCH', '/api/promises/0123abcd'],
      ['GET', '/api/promises/0123abcd/comments'], ['PUT', '/api/promises/0123abcd/note'], ['POST', '/api/promises/0123abcd/close'],
      ['GET', '/api/promises/archive'], ['POST', '/api/promises/search'], ['DELETE', '/api/promises/x/y/z'],
      ['POST', '/api/promises/'], ['PUT', '/api/promises/'],
    ]
    for (const [method, target] of outside) {
      const r = await call(method, target, a, method === 'GET' ? undefined : method === 'PUT' ? closeBody() : VALID)
      expect({ why: `${method} ${target}`, status: r.status, json: r.json }, `${method} ${target}`).toEqual({
        why: `${method} ${target}`,
        status: 403,
        json: {
          error: `a sub-agent token may not call ${method} ${target} (outside the agent API allowlist); send the request to ${MAIN_AGENT_ID} via /api/messages`,
          rule: 'agent-token-scope',
          agent: 'agent-a',
          main_agent: MAIN_AGENT_ID,
        },
      })
    }
    expect(rows()).toEqual(untouched)

    // The entries themselves: two, exact, and no wildcard below /api/promises.
    const { AGENT_TOKEN_ALLOWLIST } = await import('../web/auth-gate.js')
    const promiseEntries = AGENT_TOKEN_ALLOWLIST.filter((entry) => entry.pattern.source.replace(/\\\//g, '/').startsWith('^/api/promises'))
    expect(promiseEntries.map((entry) => [entry.methods, entry.pattern.toString()])).toEqual([
      [['GET', 'POST'], '/^\\/api\\/promises$/'],
      [['PUT'], '/^\\/api\\/promises\\/[^/]+$/'],
    ])

    // Foreign paths are not this route's: it answers nothing and tells the dispatcher to go on.
    const mainAuth: RouteContext['auth'] = { kind: 'token', agent: MAIN_AGENT_ID }
    const foreign: Array<[string, string]> = [
      ['GET', '/api/promisesx'], ['POST', '/api/promisesx'], ['PUT', '/api/promisesx/0123abcd'], ['DELETE', '/api/promises-extra'],
      ['GET', '/api/promise'], ['GET', '/api/notes'], ['GET', '/api/agents/promises'],
      ['GET', '/api/promises/abc/def'], ['PUT', '/api/promises/0123abcd/comment'], ['GET', '/api/promises/0123abcd/'],
      ['GET', '/api/promises/'], ['POST', '/api/promises/'], ['PUT', '/api/promises/'],
    ]
    for (const [method, target] of foreign) {
      const r = await callAs(method, target, mainAuth, method === 'GET' ? undefined : VALID)
      expect({ why: `${method} ${target}`, handled: r.handled }, `${method} ${target}`).toEqual({ why: `${method} ${target}`, handled: false })
    }

    // A recognized path with an unsupported method: 405, the Allow header, the fixed body.
    const hint = 'The method is the problem, not the id in the path.'
    for (const method of ['DELETE', 'PATCH', 'PUT', 'HEAD', 'OPTIONS']) {
      const r = await call(method, '/api/promises', MAIN)
      expect({ method, status: r.status, allow: r.headers.allow, json: r.json }).toEqual({
        method, status: 405, allow: 'GET, POST',
        json: { error: `Method ${method} not allowed here. Allowed: GET, POST.`, hint },
      })
      expect(r.headers['cache-control']).toBe('private, no-store')
    }
    for (const method of ['GET', 'POST', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
      const r = await call(method, '/api/promises/0123abcd', MAIN)
      expect({ method, status: r.status, allow: r.headers.allow, json: r.json }).toEqual({
        method, status: 405, allow: 'PUT',
        json: { error: `Method ${method} not allowed here. Allowed: PUT.`, hint },
      })
    }
    // There is no single-promise GET and no HEAD branch, for anyone.
    expect((await call('GET', '/api/promises/0123abcd', MAIN)).status).toBe(405)
    // HEAD counts as GET at the gate, so a per-agent token reaches this 405 (the gate may refuse other methods first).
    const head = await call('HEAD', '/api/promises', a)
    expect({ status: head.status, allow: head.headers.allow }).toEqual({ status: 405, allow: 'GET, POST' })

    // The 405 comes before the principal check: a session and a device key get it too, on a method each may not use at all...
    const session: Credential = { kind: 'session', cookie: sessionCookie('tulajdonos-allowlist') }
    const device: Credential = { kind: 'device', key: createDeviceKey('promises-laptop', { scope: 'full' }).key }
    for (const cred of [session, device]) {
      for (const [method, target] of [['DELETE', '/api/promises'], ['POST', '/api/promises/0123abcd']]) {
        const r = await call(method, target, cred, VALID)
        expect({ kind: cred.kind, method, target, status: r.status, allow: r.headers.allow }).toEqual({ kind: cred.kind, method, target, status: 405, allow: target === '/api/promises' ? 'GET, POST' : 'PUT' })
      }
    }
    // ...but never without a principal: authentication comes before the method.
    const anonymous = await call('DELETE', '/api/promises', { kind: 'none' })
    expect({ status: anonymous.status, json: anonymous.json }).toEqual({ status: 401, json: { error: 'Unauthorized' } })

    expect(rows()).toEqual(untouched)
  })
})

describe('the per-agent open-promise cap (POST)', () => {
  // The server clock, frozen: the cap itself is clock-free, but every deadline below
  // has to be future relative to `now` (the grace). Restored so no other test sees a
  // stopped clock.
  const NOW = 1900000500
  const DUE = NOW + 3600
  const CAP_429 = { error: 'Open promise limit reached', rule: 'promise-open-limit', limit: 20 }

  /** Files `n` promises for `cred`, each expected to be accepted. */
  async function fill(cred: Credential, n: number, overrides: Record<string, unknown> = {}): Promise<void> {
    for (let i = 0; i < n; i++) {
      const r = await call('POST', '/api/promises', cred, { ...VALID, due_at: DUE, ...overrides })
      expect(r.status, `filing #${i + 1} of ${n}`).toBe(201)
    }
  }

  /** Every table's row count: nothing anywhere else in the database may move on a 429. */
  const tableCounts = (): Array<[string, number]> =>
    ((getDb().prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>)
      .map((t) => [t.name, (getDb().prepare(`SELECT count(*) AS n FROM "${t.name}"`).get() as { n: number }).n] as [string, number]))

  beforeEach(() => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000)
    onTestFinished(() => clock.mockRestore())
  })

  it('the_21st_open_promise_is_a_429_that_writes_nothing', async () => {
    const a = asAgent('agent-a')
    await fill(a, 20)
    expect(rowCount()).toBe(20)
    expect(rows().every((p) => p.agent === 'agent-a' && p.status === 'open')).toBe(true)

    const before = rows()
    const tablesBefore = tableCounts()
    const r = await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })
    expect({ status: r.status, json: r.json }).toEqual({ status: 429, json: CAP_429 })
    // no Retry-After: the capacity frees up when a promise closes, not at a known time
    expect(r.headers['retry-after']).toBeUndefined()
    expect(rows()).toEqual(before)
    expect(tableCounts()).toEqual(tablesBefore) // no promise, no queue row, no board write

    // A second refusal changes nothing either.
    const again = await call('POST', '/api/promises', a, { ...VALID, due_at: DUE + 60 })
    expect(again.status).toBe(429)
    expect(again.json).toEqual(CAP_429)
    expect(rows()).toEqual(before)
  })

  it('the_cap_is_per_authenticated_agent_and_no_request_field_moves_it', async () => {
    await fill(asAgent('agent-a'), 20)
    const before = rows()

    // agent-b's OWN credential, with the body and the header all naming agent-a:
    // the cap stays with the credential, so the filing is agent-b's and is accepted.
    const spoof = await call('POST', '/api/promises', asAgent('agent-b'), {
      ...VALID, due_at: DUE, agent: 'agent-a', agent_id: 'agent-a', from: 'agent-a',
    }, { 'x-agent-id': 'agent-a' })
    expect(spoof.status).toBe(201)
    expect(spoof.json.promise.agent).toBe('agent-b')

    // The shared token naming agent-a is refused outright, as always -- and writes nothing.
    const warn = vi.spyOn((await import('../logger.js')).logger, 'warn').mockImplementation(() => undefined as never)
    try {
      const shared = await call('POST', '/api/promises', MAIN, { ...VALID, due_at: DUE, agent: 'agent-a' }, { 'x-agent-id': 'agent-a' })
      expect(shared.status).toBe(403)
      expect(shared.json.rule).toBe('agent-identity-binding')
      expect(rowCount()).toBe(21)
    } finally {
      warn.mockRestore()
    }

    // agent-a is still exactly at the cap.
    const denied = await call('POST', '/api/promises', asAgent('agent-a'), { ...VALID, due_at: DUE })
    expect(denied.status).toBe(429)
    expect(denied.json).toEqual(CAP_429)
    expect(rows().filter((p) => p.agent === 'agent-a')).toEqual(before)
  })

  it('closing_one_promise_frees_exactly_one_slot', async () => {
    const a = asAgent('agent-a')
    await fill(a, 20)
    expect((await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })).status).toBe(429)

    // done frees one...
    const done = rows()[0]!
    expect((await put(done.id, a, closeBody('done', 'finished'))).status).toBe(200)
    const refilled = await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })
    expect(refilled.status).toBe(201)
    // ...and the very next one is at the cap again.
    const next = await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })
    expect(next.status).toBe(429)
    expect(next.json).toEqual(CAP_429)

    // withdrawn frees one, just the same.
    const withdrawn = rows().find((p) => p.agent === 'agent-a' && p.status === 'open')!
    expect((await put(withdrawn.id, a, closeBody('withdrawn', 'dropped'))).status).toBe(200)
    expect((await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })).status).toBe(201)
    expect((await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })).status).toBe(429)
  })

  it('open_rows_still_count_once_nudged_or_escalated', async () => {
    const a = asAgent('agent-a')
    await fill(a, 20)
    // The sweep's markers are set; the rows are open, so the cap still sees all 20.
    getDb().prepare(`UPDATE promises SET nudged_at = ?, escalated_at = ? WHERE agent = 'agent-a' AND status = 'open'`)
      .run(NOW, NOW + 3600)
    const r = await call('POST', '/api/promises', a, { ...VALID, due_at: DUE })
    expect({ status: r.status, json: r.json }).toEqual({ status: 429, json: CAP_429 })
    expect(rows().filter((p) => p.agent === 'agent-a' && p.escalated_at !== null)).toHaveLength(20)
  })
})

describe('the domain helpers the route stands on', () => {
  const { closePromise, createPromise, getPromise, listPromises } = domain
  type Closed = Extract<ReturnType<typeof closePromise>, { kind: 'closed' | 'unchanged' }>

  it('listPromises_defaults_to_open_and_matches_the_agent_exactly', () => {
    const make = (input: Partial<Parameters<typeof createPromise>[1]>) =>
      createPromise(getDb(), { agent: 'agent-a', to_whom: 'Dani', what: 'a promise', due_at: 1000, ...input }, 1000)
    const open = make({})
    const ownDone = make({ agent: 'Agent-A' }) // another agent, whose name differs only in case
    const mainWithdrawn = make({ agent: MAIN_AGENT_ID })
    const doneRow = closePromise(getDb(), ownDone.id, 'Agent-A', 'done', 'finished', 1500)
    const withdrawnRow = closePromise(getDb(), mainWithdrawn.id, MAIN_AGENT_ID, 'withdrawn', 'dropped', 1600)

    // omitted status means open: with no filters, with an empty object, with only an agent
    expect(listPromises(getDb())).toEqual([open])
    expect(listPromises(getDb(), {})).toEqual([open])
    expect(listPromises(getDb(), { agent: 'agent-a' })).toEqual([open])
    expect(listPromises(getDb(), { status: 'open' })).toEqual([open])

    // the agent match is exact and case-sensitive: no other spelling, no prefix
    expect(listPromises(getDb(), { agent: 'Agent-A', status: 'done' })).toEqual([getPromise(getDb(), ownDone.id)])
    expect(listPromises(getDb(), { agent: 'AGENT-A', status: 'done' })).toEqual([])
    expect(listPromises(getDb(), { agent: 'agent', status: 'done' })).toEqual([])
    expect(listPromises(getDb(), { agent: `${MAIN_AGENT_ID}2`, status: 'withdrawn' })).toEqual([])

    // status and agent combine with AND
    expect(listPromises(getDb(), { agent: MAIN_AGENT_ID, status: 'withdrawn' })).toEqual([getPromise(getDb(), mainWithdrawn.id)])
    expect(listPromises(getDb(), { agent: MAIN_AGENT_ID, status: 'done' })).toEqual([])
    expect(listPromises(getDb(), { status: 'done' })).toEqual([getPromise(getDb(), ownDone.id)])
    expect(listPromises(getDb(), { agent: 'nobody' })).toEqual([])
    expect(doneRow).toMatchObject({ kind: 'closed' })
    expect(withdrawnRow).toMatchObject({ kind: 'closed' })

    // no page and no limit: every row comes back, in the module's order. The rows go
    // in through SQL, not createPromise: this is a fixture for the listing order, and
    // agent-a is already at the per-agent open-promise cap here.
    const bulk = getDb().prepare(`
      INSERT INTO promises (id, agent, to_whom, what, due_at, card_id, status, close_reason, nudged_at, escalated_at, created_at, updated_at)
      VALUES (?, 'agent-a', 'Dani', 'a promise', ?, NULL, 'open', NULL, NULL, NULL, 1000, 1000)
    `)
    for (let i = 0; i < 60; i++) bulk.run(String(i).padStart(8, '0'), 2000 + i)
    const all = listPromises(getDb(), { agent: 'agent-a' })
    expect(all).toHaveLength(61)
    expect(all.map((p) => p.due_at)).toEqual([1000, ...Array.from({ length: 60 }, (_, i) => 2000 + i)])
  })

  it('closePromise_normalizes_the_reason_and_reports_exactly_why_it_did_not_close', () => {
    const p = createPromise(getDb(), { agent: 'agent-a', to_whom: 'Dani', what: 'a promise', due_at: 1000, card_id: 'abcd1234' }, 1000)

    // getPromise: the row, or nothing. card_id absent: NULL.
    expect(getPromise(getDb(), 'ffffffff')).toBeUndefined()
    expect(getPromise(getDb(), p.id)).toEqual(p)
    expect(createPromise(getDb(), { agent: 'agent-a', to_whom: 'Dani', what: 'no card', due_at: 1000 }, 1000).card_id).toBeNull()

    // A status that closes nothing is a caller's bug, not a result: thrown, and nothing is written.
    for (const status of ['open', 'DONE', 'closed', '']) {
      expect(() => closePromise(getDb(), p.id, 'agent-a', status as never, 'x', 2000), status).toThrow(RangeError)
    }
    expect(getPromise(getDb(), p.id)).toEqual(p)

    // The three non-closures are bare discriminants: there is nothing else on them to misread.
    expect(closePromise(getDb(), 'ffffffff', 'agent-a', 'done', 'x', 2000)).toEqual({ kind: 'not_found' })
    expect(closePromise(getDb(), p.id, 'agent-b', 'done', 'x', 2000)).toEqual({ kind: 'forbidden' })
    expect(closePromise(getDb(), p.id, MAIN_AGENT_ID, 'withdrawn', 'x', 2000)).toEqual({ kind: 'forbidden' })
    expect(getPromise(getDb(), p.id)).toEqual(p)

    // A close keeps everything but the status, the reason and updated_at -- created_at, the card, both markers.
    getDb().prepare('UPDATE promises SET nudged_at = ? WHERE id = ?').run(1700, p.id)
    const nudged = getPromise(getDb(), p.id)
    const closed = closePromise(getDb(), p.id, 'agent-a', 'done', '  Shipped\n', 2000) as Closed
    expect(closed).toEqual({ kind: 'closed', promise: { ...nudged, status: 'done', close_reason: 'Shipped', updated_at: 2000 } })

    // The reason is stored normalized, whoever calls -- so the same close padded differently is the same close.
    expect(closePromise(getDb(), p.id, 'agent-a', 'done', '\tShipped  ', 9000)).toEqual({ kind: 'unchanged', promise: closed.promise })
    expect(closePromise(getDb(), p.id, 'agent-a', 'withdrawn', 'Shipped', 9000)).toEqual({ kind: 'conflict' })
    expect(closePromise(getDb(), p.id, 'agent-a', 'done', 'Lost it', 9000)).toEqual({ kind: 'conflict' })
    // never reopened
    expect(() => closePromise(getDb(), p.id, 'agent-a', 'open' as never, 'again', 9000)).toThrow(RangeError)
    expect(getPromise(getDb(), p.id)).toEqual(closed.promise)
  })
})
