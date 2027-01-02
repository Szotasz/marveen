// APPROVALLISTSCOPE1220: a sub-agent's own token (AGENT_TOKENS) reads only the
// approval rows it filed or the main agent granted to it (for_agent), on both
// GET /api/approvals and GET /api/approvals/:id. A foreign id gets the same 403
// body as an unknown one (as on consume), so the answer says nothing about
// existence. The shared token and the owner's dashboard session still see every
// row, exactly as before.
//
// The requests go through the real gate (gateRequest) and then the real route,
// the way web.ts chains them (the harness of approvals-consume-agent-grant.test.ts).
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, MAIN_AGENT_ID: 'fo-agens', TELEGRAM_BOT_TOKEN: '' }
})
vi.mock('../web/telegram.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/telegram.js')>()
  return { ...real, sendTelegramMessage: vi.fn(async () => null) }
})

import { initDatabase, createDashboardUser } from '../db.js'
import { gateRequest, SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../web/auth-sessions.js'
import { tryHandleApprovals } from '../web/routes/approvals.js'
import type { RouteContext } from '../web/routes/types.js'

const MAIN = 'fo-agens'
const X = 'alfa'
const Y = 'beta'
const MAIN_TOKEN = 'f'.repeat(64)
const TOK: Record<string, string> = { [X]: 'a'.repeat(64), [Y]: 'b'.repeat(64) }
const resolver = (t: string): string | null => Object.entries(TOK).find(([, v]) => v === t)?.[0] ?? null
const HASH = 'ab'.repeat(32)
const CAT = 'teszt_inditas'

type Out = { status: number; body: any }

let ownerCookie = ''

function mkReq(token: string, body: unknown): http.IncomingMessage {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(r as unknown as { headers: Record<string, string> }).headers = {
    authorization: `Bearer ${token}`,
    ...(token === MAIN_TOKEN && ownerCookie ? { cookie: `${SESSION_COOKIE_NAME}=${ownerCookie}` } : {}),
  }
  return r
}

function mkRes(out: Out): http.ServerResponse {
  const res = {
    writeHead(code: number) { out.status = code; return res },
    end(data?: unknown) { if (data !== undefined) { try { out.body = JSON.parse(String(data)) } catch { out.body = String(data) } } },
    setHeader() { return res },
  }
  return res as unknown as http.ServerResponse
}

/** gate -> route, as web.ts runs them. */
async function call(method: string, path: string, token: string, body?: unknown): Promise<Out> {
  const out: Out = { status: 0, body: null }
  const req = mkReq(token, body)
  const res = mkRes(out)
  const url = new URL(`http://127.0.0.1${path}`)
  const auth = await gateRequest(req, res, url, url.pathname, method, {
    dashboardToken: MAIN_TOKEN, resolveAgentToken: resolver, mainAgentId: MAIN,
  })
  if (auth === null) return out
  const ctxAuth = auth.kind === 'token' ? { kind: 'token' as const, agent: auth.agent, ...(auth.tokenAgent ? { tokenAgent: auth.tokenAgent } : {}) } : undefined
  const ctx: RouteContext = { req, res, path: url.pathname, method, url, auth: ctxAuth }
  expect(await tryHandleApprovals(ctx)).toBe(true)
  await new Promise((r) => setImmediate(r))
  return out
}

/** The route alone with a given principal: the owner's session, or a sub-agent without the gate table. */
async function routeAs(path: string, auth: RouteContext['auth']): Promise<Out> {
  const out: Out = { status: 0, body: null }
  const req = mkReq('unused', undefined)
  const res = mkRes(out)
  const url = new URL(`http://127.0.0.1${path}`)
  expect(await tryHandleApprovals({ req, res, path: url.pathname, method: 'GET', url, auth })).toBe(true)
  return out
}

async function file(token: string, agent: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call('POST', '/api/approvals', token, { agent_id: agent, category: CAT, action_description: `kerelem ${agent}`, content_hash: HASH, ...extra })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.id as string
}

let ownX = ''
let ownY = ''
let grantX = ''
let grantY = ''

beforeEach(async () => {
  initDatabase(':memory:')
  _clearSessionCacheForTest()
  const owner = createDashboardUser('owner', 'x'.repeat(60))
  ownerCookie = createSession({ userId: owner.id, username: 'owner' })
  ownX = await file(TOK[X]!, X)
  ownY = await file(TOK[Y]!, Y)
  grantX = await file(MAIN_TOKEN, MAIN, { owner_approved_message_id: 4711, for_agent: X })
  grantY = await file(MAIN_TOKEN, MAIN, { owner_approved_message_id: 4712, for_agent: Y })
})

const ids = (r: Out): string[] => (r.body as Array<{ id: string }>).map((a) => a.id).sort()

describe('GET /api/approvals with a sub-agent token', () => {
  it('lists only the rows the caller filed or was granted', async () => {
    const r = await call('GET', '/api/approvals', TOK[X]!)
    expect(r.status).toBe(200)
    expect(ids(r)).toEqual([ownX, grantX].sort())
  })

  it('the other agent sees its own set, not the first one', async () => {
    const r = await call('GET', '/api/approvals', TOK[Y]!)
    expect(ids(r)).toEqual([ownY, grantY].sort())
  })

  it('?agent= naming another agent narrows, never widens', async () => {
    expect(ids(await call('GET', `/api/approvals?agent=${Y}`, TOK[X]!))).toEqual([])
    expect(ids(await call('GET', `/api/approvals?agent=${MAIN}`, TOK[X]!))).toEqual([grantX])
  })

  it('the limit counts the caller\'s rows: newer foreign rows do not push its own out', async () => {
    for (let i = 0; i < 5; i++) await file(TOK[Y]!, Y)
    const r = await call('GET', '/api/approvals?limit=2', TOK[X]!)
    expect(ids(r)).toEqual([ownX, grantX].sort())
  })

  it('the route filters without the gate table too', async () => {
    const r = await routeAs('/api/approvals', { kind: 'token', agent: X, tokenAgent: X })
    expect(ids(r)).toEqual([ownX, grantX].sort())
  })
})

describe('GET /api/approvals/:id with a sub-agent token', () => {
  it('reads its own and its granted row', async () => {
    const own = await call('GET', `/api/approvals/${ownX}`, TOK[X]!)
    expect(own.status).toBe(200)
    expect(own.body.id).toBe(ownX)
    const granted = await call('GET', `/api/approvals/${grantX}`, TOK[X]!)
    expect(granted.status).toBe(200)
    expect(granted.body.id).toBe(grantX)
  })

  it('a foreign row gets the same 403 body as an unknown id', async () => {
    const foreign = await call('GET', `/api/approvals/${ownY}`, TOK[X]!)
    const grantedOther = await call('GET', `/api/approvals/${grantY}`, TOK[X]!)
    const unknown = await call('GET', '/api/approvals/nincs-ilyen-sor', TOK[X]!)
    expect(foreign.status, JSON.stringify(foreign.body)).toBe(403)
    expect(foreign.body.rule).toBe('agent-identity-binding')
    expect(foreign.body.agent).toBe(X)
    expect(JSON.stringify(foreign.body)).not.toContain(ownY)
    expect(grantedOther).toEqual(foreign)
    expect(unknown).toEqual(foreign)
  })

  it('the route refuses a foreign row without the gate table too', async () => {
    const r = await routeAs(`/api/approvals/${ownY}`, { kind: 'token', agent: X, tokenAgent: X })
    expect(r.status).toBe(403)
  })
})

describe('the shared token and the owner session are unchanged', () => {
  it('the shared token lists every row and reads any row; an unknown id stays 404', async () => {
    expect(ids(await call('GET', '/api/approvals', MAIN_TOKEN))).toEqual([ownX, ownY, grantX, grantY].sort())
    const r = await call('GET', `/api/approvals/${ownY}`, MAIN_TOKEN)
    expect(r.status).toBe(200)
    expect(r.body.id).toBe(ownY)
    expect((await call('GET', '/api/approvals/nincs-ilyen-sor', MAIN_TOKEN)).status).toBe(404)
  })

  it('a self-asserted X-Agent-Id on the shared token narrows neither the list nor a row read', async () => {
    const r = await routeAs('/api/approvals', { kind: 'token', agent: X })
    expect(ids(r)).toEqual([ownX, ownY, grantX, grantY].sort())
    const row = await routeAs(`/api/approvals/${ownY}`, { kind: 'token', agent: X })
    expect(row.status).toBe(200)
    expect(row.body.id).toBe(ownY)
  })

  it('the owner\'s dashboard session lists every row and reads a sub-agent\'s row', async () => {
    const session = { kind: 'session', user: 'owner' } as RouteContext['auth']
    expect(ids(await routeAs('/api/approvals?limit=500', session))).toEqual([ownX, ownY, grantX, grantY].sort())
    const r = await routeAs(`/api/approvals/${ownY}`, session)
    expect(r.status).toBe(200)
    expect(r.body.id).toBe(ownY)
  })
})
