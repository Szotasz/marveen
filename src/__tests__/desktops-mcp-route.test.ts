// DESKTOPLEASE1206 phase 3b: the owner's desktop writes resync the marveen-desktop entry of the sub-agents' MCP
// config (desktop-mcp.ts syncAgentDesktopMcp, through the desktopMcpDeps seam) and answer the agents whose file
// changed as restartAgents, like the web-login routes do. Pinned: a create, a change and a delete each resync once,
// after the write; a refused write and every other route (list, lease, release, revoke, tools, call) resync nothing;
// a failing resync never fails the write (restartAgents is then empty, one warning is logged, the error text is not).
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const h = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  logs: [] as string[],
  agents: ['geri', 'dani'],
}))

vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  setSecret: (id: string, _label: string, value: string) => { h.vault.set(id, value) },
  getSecret: (id: string) => h.vault.get(id) ?? null,
  deleteSecret: (id: string) => h.vault.delete(id),
  listSecrets: () => [...h.vault.keys()].map((id) => ({ id, label: id, createdAt: '', updatedAt: '' })),
}))
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), listAgentNames: () => [...h.agents] }))
vi.mock('../logger.js', async (orig) => {
  const real = await orig<typeof import('../logger.js')>()
  const rec = (lvl: string) => (...a: unknown[]) => { h.logs.push(`${lvl} ${JSON.stringify(a)}`) }
  return { ...real, logger: { ...real.logger, info: rec('info'), warn: rec('warn'), error: rec('error') } }
})

const { initDatabase, getDb } = await import('../db.js')
const { tryHandleDesktops } = await import('../web/routes/desktops.js')
const { desktopDeps } = await import('../web/desktops.js')
const { desktopForwardDeps } = await import('../web/desktop-forward.js')
const { desktopMcpDeps } = await import('../web/desktop-mcp.js')

const ENDPOINT = 'https://desk-1.example.net:8443/mcp'
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const ownToken = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent, tokenAgent: agent })
const SYNC_ERROR_MARK = 'sync-' + 'err-' + 'Qz81'

async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown, key?: string) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(raw) as unknown as http.IncomingMessage
  req.headers = { 'content-type': 'application/json', ...(key === undefined ? {} : { 'x-desktop-lease-key': key }) }
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString() },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  const handled = await tryHandleDesktops({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })
  expect(handled).toBe(true)
  return { status: out.status || 200, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

let syncs = 0
let syncAnswer: () => string[] = () => ['geri']

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM desktops; DELETE FROM desktop_leases; DELETE FROM action_log')
  h.vault.clear(); h.logs.length = 0
  desktopDeps.now = () => Date.UTC(2026, 11, 7, 2, 0, 0)
  desktopForwardDeps.forward = (async () => ({ ok: true, value: [] })) as typeof desktopForwardDeps.forward
  syncs = 0
  syncAnswer = () => ['geri']
  desktopMcpDeps.sync = () => { syncs++; return syncAnswer() }
})

describe('the owner\'s desktop writes resync the agents\' MCP entry', () => {
  it('a create, a change and a delete each resync once and answer the agents to restart', async () => {
    const c = await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri'] })
    expect(c.status).toBe(201)
    expect(c.json().restartAgents).toEqual(['geri'])
    expect(c.json().desktop.id).toBe('desk-1')
    expect(syncs).toBe(1)

    syncAnswer = () => ['dani', 'geri']
    const u = await call('PATCH', '/api/desktops/desk-1', SESSION, { allowedAgents: ['dani'] })
    expect(u.status).toBe(200)
    expect(u.json().restartAgents).toEqual(['dani', 'geri'])
    expect(u.json().desktop.allowedAgents).toEqual(['dani'])
    expect(syncs).toBe(2)

    syncAnswer = () => ['dani']
    const d = await call('DELETE', '/api/desktops/desk-1', SESSION)
    expect(d.status).toBe(200)
    expect(d.json()).toEqual({ deleted: true, restartAgents: ['dani'] })
    expect(syncs).toBe(3)
  })

  it('the resync runs after the write: it sees the new state', async () => {
    const seen: string[] = []
    syncAnswer = () => { seen.push(JSON.stringify(getDb().prepare('SELECT id, allowed_agents FROM desktops').all())); return [] }
    await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri'] })
    await call('PATCH', '/api/desktops/desk-1', SESSION, { allowedAgents: ['dani'] })
    await call('DELETE', '/api/desktops/desk-1', SESSION)
    expect(seen).toEqual([
      JSON.stringify([{ id: 'desk-1', allowed_agents: JSON.stringify(['geri']) }]),
      JSON.stringify([{ id: 'desk-1', allowed_agents: JSON.stringify(['dani']) }]),
      JSON.stringify([]),
    ])
  })

  it('a refused write and every other route resync nothing', async () => {
    expect((await call('POST', '/api/desktops', SESSION, '{nope')).status).toBe(400)
    expect((await call('POST', '/api/desktops', SESSION, { id: 'BAD ID', endpointUrl: ENDPOINT })).status).toBe(400)
    expect((await call('POST', '/api/desktops', ownToken('geri'), { id: 'desk-9', endpointUrl: ENDPOINT })).status).toBe(403)
    expect((await call('PATCH', '/api/desktops/nope', SESSION, { label: 'x' })).status).toBe(404)
    expect((await call('DELETE', '/api/desktops/nope', SESSION)).status).toBe(404)
    expect(syncs).toBe(0)

    await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri'] })
    syncs = 0
    expect((await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT })).status).toBe(409)
    await call('GET', '/api/desktops', SESSION)
    await call('GET', '/api/desktops', ownToken('geri'))
    const key = (await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})).json().leaseKey as string
    expect(key).toBeTruthy()
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    expect((await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)).status).toBe(200)
    expect((await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click' }, key)).status).toBe(200)
    expect((await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, key)).status).toBe(200)
    expect(syncs).toBe(0)
  })

  it('a revoke resyncs: the holder left allowedAgents, so its proxy goes', async () => {
    await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    syncs = 0
    expect((await call('POST', '/api/desktops/desk-1/revoke', SESSION)).status).toBe(200)
    expect(syncs).toBe(1)
    // A revoke with no live lease changed nothing, so it resyncs nothing.
    expect((await call('POST', '/api/desktops/desk-1/revoke', SESSION)).json()).toEqual({ revoked: false })
    expect(syncs).toBe(1)
  })

  it('a failing resync does not fail the write: restartAgents is empty, one warning, no error text', async () => {
    syncAnswer = () => { throw new Error(SYNC_ERROR_MARK) }
    const c = await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri'] })
    expect(c.status).toBe(201)
    expect(c.json().restartAgents).toEqual([])
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM desktops').get()).toEqual({ n: 1 })
    const u = await call('PATCH', '/api/desktops/desk-1', SESSION, { label: 'Lab' })
    expect(u.status).toBe(200)
    expect(u.json().restartAgents).toEqual([])
    const d = await call('DELETE', '/api/desktops/desk-1', SESSION)
    expect(d.status).toBe(200)
    expect(d.json()).toEqual({ deleted: true, restartAgents: [] })
    const warns = h.logs.filter((l) => l.startsWith('warn ') && l.includes('desktop-mcp-sync-failed'))
    expect(warns).toHaveLength(3)
    expect(h.logs.join('\n')).not.toContain(SYNC_ERROR_MARK)
  })
})
