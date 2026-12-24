// Review of #3357 (desktops): who a lease and a call speak for, the main agent's missing proxy, what a revoke
// ends, and what an endpoint change does with the bearer. Each block pins one finding.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const h = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  agents: ['geri', 'dani'],
  agentTokens: false,
  listed: [] as string[],
}))

vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  setSecret: (id: string, _label: string, value: string) => { h.vault.set(id, value) },
  getSecret: (id: string) => h.vault.get(id) ?? null,
  deleteSecret: (id: string) => h.vault.delete(id),
  listSecrets: () => [...h.vault.keys()].map((id) => ({ id, label: id, createdAt: '', updatedAt: '' })),
}))
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), listAgentNames: () => [...h.agents] }))
vi.mock('../web/agent-tokens.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-tokens.js')>()), agentTokenMode: (name: string) => (h.listed.includes(name) ? 'listed' : h.agentTokens ? 'fleet' : 'off') }))

const { initDatabase, getDb } = await import('../db.js')
const { tryHandleDesktops } = await import('../web/routes/desktops.js')
const { desktopDeps, desktopBearerSecretId, leaseDesktop } = await import('../web/desktops.js')
const { desktopMcpDeps } = await import('../web/desktop-mcp.js')
const { desktopForwardDeps } = await import('../web/desktop-forward.js')
const { MAIN_AGENT_ID } = await import('../config.js')

const ENDPOINT = 'https://desk-1.example.net:8443/mcp'
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const claims = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent })
const ownToken = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent, tokenAgent: agent })

async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown, key?: string) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Readable.from(raw) as unknown as http.IncomingMessage
  req.headers = { 'content-type': 'application/json', ...(key === undefined ? {} : { 'x-desktop-lease-key': key }) }
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString() },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await tryHandleDesktops({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })).toBe(true)
  return { status: out.status || 200, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

async function create(extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/desktops', SESSION, { id: 'desk-1', label: 'Office PC', endpointUrl: ENDPOINT, allowedAgents: ['geri'], ...extra })
  expect(r.status).toBe(201)
}

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM desktops; DELETE FROM desktop_leases; DELETE FROM action_log')
  h.vault.clear()
  h.agentTokens = false
  h.listed = []
  desktopDeps.now = () => Date.UTC(2026, 11, 9, 8, 0, 0)
  desktopMcpDeps.sync = () => []
  // Nothing leaves the test: a call that gets this far is answered here.
  desktopForwardDeps.forward = async () => ({ ok: false, code: 'upstream_error' }) as Awaited<ReturnType<typeof desktopForwardDeps.forward>>
})

describe('F: with per-agent tokens on, a claimed name is not an identity', () => {
  it('AGENT_TOKENS on: the shared token claiming a sub-agent cannot lease; the sub-agent\'s own token can', async () => {
    await create()
    h.agentTokens = true
    const claimed = await call('POST', '/api/desktops/desk-1/lease', claims('geri'), {})
    expect([claimed.status, claimed.json().code]).toEqual([403, 'agent_token_required'])
    const own = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    expect(own.status).toBe(201)
  })

  it('AGENT_TOKENS on: a claimed name cannot call through a lease the sub-agent holds', async () => {
    await create()
    h.agentTokens = true
    const lease = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    const key = lease.json().leaseKey as string
    const r = await call('POST', '/api/desktops/desk-1/call', claims('geri'), { name: 'screenshot' }, key)
    expect([r.status, r.json().code]).toEqual([403, 'agent_token_required'])
  })

  it('AGENT_TOKENS on: a claimed name lists no desktops; the sub-agent\'s own token lists its own', async () => {
    await create()
    h.agentTokens = true
    expect((await call('GET', '/api/desktops', claims('geri'))).json().desktops).toEqual([])
    const own = await call('GET', '/api/desktops', ownToken('geri'))
    expect(own.json().desktops.map((d: { id: string }) => d.id)).toEqual(['desk-1'])
  })

  it('AGENT_TOKENS_FOR: a claimed name does not speak for an agent on the list; its own token does, and another agent is as before', async () => {
    await create()
    h.listed = ['geri']
    const claimed = await call('POST', '/api/desktops/desk-1/lease', claims('geri'), {})
    expect([claimed.status, claimed.json().code]).toEqual([403, 'agent_token_required'])
    expect((await call('GET', '/api/desktops', claims('geri'))).json().desktops).toEqual([])
    expect((await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})).status).toBe(201)
    h.listed = ['someone-else']
    expect((await call('GET', '/api/desktops', claims('geri'))).json().desktops.map((d: { id: string }) => d.id)).toEqual(['desk-1'])
  })

  it('AGENT_TOKENS off (the default): the claim still works, as before', async () => {
    await create()
    const r = await call('POST', '/api/desktops/desk-1/lease', claims('geri'), {})
    expect(r.status).toBe(201)
  })
})

describe('4b: the main agent has no desktop proxy, so it is not a desktop agent', () => {
  it('the owner cannot allow the main agent on a desktop', async () => {
    const r = await call('POST', '/api/desktops', SESSION, { id: 'desk-1', label: 'Office PC', endpointUrl: ENDPOINT, allowedAgents: [MAIN_AGENT_ID] })
    expect([r.status, r.json().code]).toEqual([400, 'bad_agents'])
  })

  it('a row that already allows the main agent does not let it lease', async () => {
    await create()
    getDb().prepare('UPDATE desktops SET allowed_agents = ? WHERE id = ?').run(JSON.stringify([MAIN_AGENT_ID]), 'desk-1')
    const r = await call('POST', '/api/desktops/desk-1/lease', claims(MAIN_AGENT_ID), {})
    expect([r.status, r.json().code]).toEqual([403, 'main_agent_unsupported'])
  })

  it('a live lease the main agent took on an earlier build does not let it call', async () => {
    await create()
    getDb().prepare('UPDATE desktops SET allowed_agents = ? WHERE id = ?').run(JSON.stringify([MAIN_AGENT_ID]), 'desk-1')
    // The lease an earlier build granted (its route had no main_agent_unsupported): straight from the domain function.
    const earlier = leaseDesktop('desk-1', MAIN_AGENT_ID, 600).outcome
    expect(earlier.kind).toBe('granted')
    const key = earlier.kind === 'granted' ? earlier.key : ''
    const r = await call('POST', '/api/desktops/desk-1/call', claims(MAIN_AGENT_ID), { name: 'screenshot' }, key)
    expect([r.status, r.json().code]).toEqual([403, 'main_agent_unsupported'])
  })
})

describe('G: a revoke takes the desktop from the agent, not only the current lease', () => {
  it('after a revoke the same agent cannot lease again until the owner allows it again', async () => {
    await create()
    expect((await call('POST', '/api/desktops/desk-1/lease', claims('geri'), {})).status).toBe(201)
    const rv = await call('POST', '/api/desktops/desk-1/revoke', SESSION)
    expect(rv.json().revoked).toBe(true)
    const again = await call('POST', '/api/desktops/desk-1/lease', claims('geri'), {})
    expect([again.status, again.json().code]).toEqual([403, 'not_allowed'])
    expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { allowedAgents: ['geri'] })).status).toBe(200)
    expect((await call('POST', '/api/desktops/desk-1/lease', claims('geri'), {})).status).toBe(201)
  })
})

describe('H: a new endpoint does not inherit the old bearer', () => {
  it('changing the endpoint without naming the bearer is refused while a bearer is stored', async () => {
    await create({ bearerKey: 'old-bearer-0123456789abcdef' })
    const r = await call('PATCH', '/api/desktops/desk-1', SESSION, { endpointUrl: 'https://other.example.net/mcp' })
    expect([r.status, r.json().code]).toEqual([400, 'bearer_required'])
    expect(h.vault.get(desktopBearerSecretId('desk-1'))).toBe('old-bearer-0123456789abcdef')
  })

  it('a new endpoint with a new bearer, or with the bearer dropped, is accepted', async () => {
    await create({ bearerKey: 'old-bearer-0123456789abcdef' })
    const withNew = await call('PATCH', '/api/desktops/desk-1', SESSION, { endpointUrl: 'https://other.example.net/mcp', bearerKey: 'new-bearer-0123456789abcdef' })
    expect(withNew.status).toBe(200)
    expect(h.vault.get(desktopBearerSecretId('desk-1'))).toBe('new-bearer-0123456789abcdef')
    const dropped = await call('PATCH', '/api/desktops/desk-1', SESSION, { endpointUrl: 'https://third.example.net/mcp', bearerKey: null })
    expect(dropped.status).toBe(200)
    expect(h.vault.has(desktopBearerSecretId('desk-1'))).toBe(false)
  })

  it('a desktop with no bearer may change its endpoint as before', async () => {
    await create()
    expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { endpointUrl: 'https://other.example.net/mcp' })).status).toBe(200)
  })
})
