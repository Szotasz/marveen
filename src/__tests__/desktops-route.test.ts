// DESKTOPLEASE1206 (fa92ef22): remote desktops an agent leases for a while. What is pinned: a desktop allows nobody
// until the owner names an agent; writes and revoke are the owner's; at most one live lease per desktop, renewable by
// its holder, released only by its holder, revoked only by the owner, ended by the clock (lazily and by the sweep);
// the endpoint lives in the vault and never comes back (answers, log lines, audit rows); every step is an audit row;
// the agent-token allowlist opens the list, lease and release, nothing else.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

const { initDatabase, getDb, listActionLog } = await import('../db.js')
const { tryHandleDesktops } = await import('../web/routes/desktops.js')
const { desktopDeps, sweepExpiredDesktopLeases, desktopSecretId } = await import('../web/desktops.js')
const { desktopMcpDeps } = await import('../web/desktop-mcp.js')
const { isAgentAllowed } = await import('../web/auth-gate.js')
const { isAgentReadableDecodedVaultId, isDesktopSecretId, isWebLoginSecretId } = await import('../web/vault-acl.js')

// The endpoint carries a token in its query: the string that must never leave the vault.
const ENDPOINT = 'https://desk-1.example.net:8443/mcp?token=' + 'Dk7-endpoint-' + 'r9Qa'
const ENDPOINT_MARK = 'Dk7-endpoint-r9Qa'
const TOKEN: RouteContext['auth'] = { kind: 'token' }
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const claims = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent })
const ownToken = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent, tokenAgent: agent })

let nowMs = Date.UTC(2026, 11, 6, 22, 0, 0)
const nowSec = () => Math.floor(nowMs / 1000)

async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown, key?: string) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(raw) as unknown as http.IncomingMessage
  // Phase 3a: the lease key travels in X-Desktop-Lease-Key (release, tools, call).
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
  return { status: out.status || 200, text: out.body, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

type AuditRow = { id: number; type: string; agent_id: string | null; keys: string; summary: string }
const audit = () => getDb().prepare("SELECT id, type, agent_id, keys, summary FROM action_log WHERE type LIKE 'desktop.%' ORDER BY id").all() as AuditRow[]
const auditTypes = () => audit().map((r) => r.type)

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM desktops; DELETE FROM desktop_leases; DELETE FROM action_log')
  h.vault.clear(); h.logs.length = 0
  nowMs = Date.UTC(2026, 11, 6, 22, 0, 0)
  desktopDeps.now = () => nowMs
  // Phase 3b: no test here writes an agent's MCP config (desktops-mcp-route.test.ts pins the resync).
  desktopMcpDeps.sync = () => []
})

async function create(extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/desktops', SESSION, { id: 'desk-1', label: 'Office PC', endpointUrl: ENDPOINT, ...extra })
  expect(r.status).toBe(201)
  return r.json().desktop as Record<string, any>
}

describe('routing', () => {
  it('a path outside /api/desktops is not handled (the desktop-lock API is a different route)', async () => {
    for (const p of ['/api/desktop-lock', '/api/desktopsx', '/api/vault']) {
      const req = Readable.from([]) as unknown as http.IncomingMessage
      req.headers = {}
      const url = new URL(`http://127.0.0.1:3420${p}`)
      const res = { writeHead() { return res }, setHeader() {}, end() {} }
      expect(await tryHandleDesktops({ req, res: res as unknown as http.ServerResponse, path: p, method: 'GET', url, auth: SESSION, fedPeer: null })).toBe(false)
    }
  })

  it('a path id that is not a desktop id is 404 not_found before the caller, the owner or the body is looked at', async () => {
    await create()
    for (const bad of ['Desk-1', 'desk_1', '-desk', 'a'.repeat(65), 'desk-1%2Fx']) {
      const lease = await call('POST', `/api/desktops/${bad}/lease`, TOKEN, '{not json')
      expect([bad, lease.status, lease.json().code]).toEqual([bad, 404, 'not_found'])
      const del = await call('DELETE', `/api/desktops/${bad}`, claims('geri'))
      expect([bad, del.status, del.json().code]).toEqual([bad, 404, 'not_found'])
    }
    expect(auditTypes()).toEqual(['desktop.create'])
  })

  it('web.ts registers the route and the 60 s sweep', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'web.ts'), 'utf-8')
    expect(src).toMatch(/await tryHandleDesktops\(routeCtx\)/)
    expect(src).toMatch(/sweepExpiredDesktopLeases\(\)[\s\S]{0,120}60_000/)
  })
})

describe('a desktop allows nobody until the owner names an agent', () => {
  it('a new desktop has an empty allowedAgents list, and no agent can lease it', async () => {
    const d = await create()
    expect(d.allowedAgents).toEqual([])
    for (const agent of h.agents) {
      const r = await call('POST', '/api/desktops/desk-1/lease', ownToken(agent))
      expect(r.status).toBe(403)
      expect(r.json().code).toBe('not_allowed')
    }
    expect(getDb().prepare('SELECT COUNT(1) AS n FROM desktop_leases').get()).toEqual({ n: 0 })
  })

  it('a listed agent leases it (own token or an X-Agent-Id claim); another agent is still refused', async () => {
    await create({ allowedAgents: ['geri'] })
    expect((await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'))).status).toBe(403)
    const r = await call('POST', '/api/desktops/desk-1/lease', claims('geri'))
    expect(r.status).toBe(201)
    expect(r.json()).toEqual({ renewed: false, lease: { desktopId: 'desk-1', agent: 'geri', createdAt: nowSec(), expiresAt: nowSec() + 1800 }, leaseKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) })
  })

  it('a caller that names no agent is refused with agent_required', async () => {
    await create({ allowedAgents: ['geri'] })
    for (const auth of [TOKEN, SESSION]) {
      const r = await call('POST', '/api/desktops/desk-1/lease', auth)
      expect(r.status).toBe(403)
      expect(r.json().code).toBe('agent_required')
    }
  })

  it('a disabled desktop is refused even to a listed agent', async () => {
    await create({ allowedAgents: ['geri'], disabled: true })
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'))
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('disabled')
  })

  it('an unknown desktop is 404 not_found', async () => {
    const r = await call('POST', '/api/desktops/nope/lease', ownToken('geri'))
    expect(r.status).toBe(404)
    expect(r.json().code).toBe('not_found')
  })
})

describe('writes and revoke are the owner\'s', () => {
  it.each([
    ['POST', '/api/desktops'],
    ['PATCH', '/api/desktops/desk-1'],
    ['DELETE', '/api/desktops/desk-1'],
    ['POST', '/api/desktops/desk-1/revoke'],
  ])('%s %s: the shared token, a claim and a sub-agent token get 403 owner_session_required, before the body is read', async (method, path) => {
    for (const auth of [TOKEN, claims('geri'), ownToken('geri')]) {
      const r = await call(method, path, auth, '{not json')
      expect(r.status).toBe(403)
      expect(r.json().code).toBe('owner_session_required')
    }
    expect(getDb().prepare('SELECT COUNT(1) AS n FROM desktops').get()).toEqual({ n: 0 })
  })

  it('the owner creates, updates and deletes; delete takes the endpoint out of the vault', async () => {
    await create({ allowedAgents: ['geri'] })
    expect(h.vault.get(desktopSecretId('desk-1'))).toBe(ENDPOINT)
    expect(desktopSecretId('desk-1')).toBe('desktop-endpoint-desk-1')
    const p = await call('PATCH', '/api/desktops/desk-1', SESSION, { label: 'Front desk', allowedAgents: ['geri', 'dani'], disabled: false })
    expect(p.status).toBe(200)
    expect(p.json().desktop).toMatchObject({ id: 'desk-1', label: 'Front desk', allowedAgents: ['geri', 'dani'], disabled: false, hasEndpoint: true })
    const p2 = await call('PATCH', '/api/desktops/desk-1', SESSION, { endpointUrl: 'https://desk-2.example.net/mcp' })
    expect(p2.status).toBe(200)
    expect(h.vault.get('desktop-endpoint-desk-1')).toBe('https://desk-2.example.net/mcp')
    const d = await call('DELETE', '/api/desktops/desk-1', SESSION)
    expect(d.status).toBe(200)
    expect(d.json()).toEqual({ deleted: true, restartAgents: [] })
    expect(h.vault.has('desktop-endpoint-desk-1')).toBe(false)
    expect((await call('GET', '/api/desktops', SESSION)).json().desktops).toEqual([])
    expect((await call('DELETE', '/api/desktops/desk-1', SESSION)).status).toBe(404)
    expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { label: 'x' })).status).toBe(404)
  })

  it('deleting a leased desktop ends the lease with end_reason deleted', async () => {
    await create({ allowedAgents: ['geri'] })
    expect((await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'))).status).toBe(201)
    expect((await call('DELETE', '/api/desktops/desk-1', SESSION)).status).toBe(200)
    const row = getDb().prepare('SELECT ended_at, end_reason FROM desktop_leases').get() as { ended_at: number | null; end_reason: string | null }
    expect(row).toEqual({ ended_at: nowSec(), end_reason: 'deleted' })
  })
})

describe('validation', () => {
  it.each([
    ['a bad id', { id: 'Desk 1', endpointUrl: ENDPOINT }, 'bad_id'],
    ['an id with a slash', { id: 'a/b', endpointUrl: ENDPOINT }, 'bad_id'],
    ['an id of 65 characters', { id: 'a'.repeat(65), endpointUrl: ENDPOINT }, 'bad_id'],
    ['no endpoint', { id: 'desk-1' }, 'bad_endpoint'],
    ['a file: endpoint', { id: 'desk-1', endpointUrl: 'file:///etc/passwd' }, 'bad_endpoint'],
    ['a javascript: endpoint', { id: 'desk-1', endpointUrl: 'javascript:alert(1)' }, 'bad_endpoint'],
    ['not a URL', { id: 'desk-1', endpointUrl: 'desk-1.example.net' }, 'bad_endpoint'],
    ['an unknown agent', { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri', 'mallory'] }, 'bad_agents'],
    ['allowedAgents not an array', { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: 'geri' }, 'bad_agents'],
  ])('create with %s: 400 %s, nothing stored', async (_l, body, code) => {
    const r = await call('POST', '/api/desktops', SESSION, body)
    expect(r.status).toBe(400)
    expect(r.json().code).toBe(code)
    expect(h.vault.size).toBe(0)
    expect(getDb().prepare('SELECT COUNT(1) AS n FROM desktops').get()).toEqual({ n: 0 })
  })

  it('a broken JSON body is 400 bad_json', async () => {
    const r = await call('POST', '/api/desktops', SESSION, '{not json')
    expect(r.status).toBe(400)
    expect(r.json().code).toBe('bad_json')
  })

  it('an existing id is 409 exists, the first endpoint stays', async () => {
    await create()
    const r = await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: 'https://other.example.net/mcp' })
    expect(r.status).toBe(409)
    expect(r.json().code).toBe('exists')
    expect(h.vault.get('desktop-endpoint-desk-1')).toBe(ENDPOINT)
  })

  it('http is accepted (a Tailscale or LAN address); the main agent may not be listed (it has no desktop proxy)', async () => {
    const { MAIN_AGENT_ID } = await import('../config.js')
    const r = await call('POST', '/api/desktops', SESSION, { id: 'desk-2', endpointUrl: 'http://desk-2.tailnet.example:8000/mcp', allowedAgents: ['geri'] })
    expect(r.status).toBe(201)
    const main = await call('POST', '/api/desktops', SESSION, { id: 'desk-3', endpointUrl: 'http://desk-3.tailnet.example:8000/mcp', allowedAgents: [MAIN_AGENT_ID] })
    expect([main.status, main.json().code]).toEqual([400, 'bad_agents'])
  })

  it.each([[59], [28801], [0], [-5], [1.5], ['600']])('a lease with ttlSeconds %s is 400 bad_ttl', async (ttl) => {
    await create({ allowedAgents: ['geri'] })
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: ttl })
    expect(r.status).toBe(400)
    expect(r.json().code).toBe('bad_ttl')
  })

  it('ttlSeconds 60 and 28800 are accepted', async () => {
    await create({ allowedAgents: ['geri'] })
    expect((await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })).json().lease.expiresAt).toBe(nowSec() + 60)
    expect((await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 28800 })).json().lease.expiresAt).toBe(nowSec() + 28800)
  })
})

describe('one live lease per desktop', () => {
  it('a second agent gets 409 busy with the holder and the expiry', async () => {
    await create({ allowedAgents: ['geri', 'dani'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 600 })
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'))
    expect(r.status).toBe(409)
    expect(r.json()).toMatchObject({ code: 'busy', holder: 'geri', expiresAt: nowSec() + 600 })
  })

  it('the holder renews: same createdAt, new expiry, renewed true, still one row', async () => {
    await create({ allowedAgents: ['geri'] })
    const first = (await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 600 })).json().lease
    nowMs += 300_000
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 900 })
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ renewed: true, lease: { desktopId: 'desk-1', agent: 'geri', createdAt: first.createdAt, expiresAt: nowSec() + 900 } })
    expect(getDb().prepare('SELECT COUNT(1) AS n FROM desktop_leases').get()).toEqual({ n: 1 })
  })

  it('an expired lease is ended lazily (expired) and the next agent gets a new one', async () => {
    await create({ allowedAgents: ['geri', 'dani'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })
    nowMs += 60_000
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'))
    expect(r.status).toBe(201)
    expect(r.json().lease.agent).toBe('dani')
    const rows = getDb().prepare('SELECT agent, ended_at, end_reason FROM desktop_leases ORDER BY id').all()
    expect(rows).toEqual([
      { agent: 'geri', ended_at: nowSec(), end_reason: 'expired' },
      { agent: 'dani', ended_at: null, end_reason: null },
    ])
  })

  it('the database refuses a second live lease row for one desktop (partial unique index)', async () => {
    await create({ allowedAgents: ['geri', 'dani'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'))
    expect(() => getDb().prepare('INSERT INTO desktop_leases (desktop_id, agent, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('desk-1', 'dani', nowSec(), nowSec() + 60)).toThrow(/UNIQUE/)
  })
})

describe('release, revoke and the sweep', () => {
  it('only the holder releases, with its lease key; anyone else gets 409 not_holder', async () => {
    await create({ allowedAgents: ['geri', 'dani'] })
    const key = (await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'))).json().leaseKey as string
    const other = await call('POST', '/api/desktops/desk-1/release', ownToken('dani'), undefined, key)
    expect(other.status).toBe(409)
    expect(other.json().code).toBe('not_holder')
    const r = await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, key)
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ released: true })
    expect(getDb().prepare('SELECT end_reason FROM desktop_leases').get()).toEqual({ end_reason: 'released' })
    expect((await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, key)).json().code).toBe('not_holder')
    expect((await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'))).status).toBe(201)
  })

  it('release of an unknown desktop is 404', async () => {
    expect((await call('POST', '/api/desktops/nope/release', ownToken('geri'))).status).toBe(404)
  })

  it('the owner revokes a live lease; a revoke with none is revoked false', async () => {
    await create({ allowedAgents: ['geri'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'))
    const r = await call('POST', '/api/desktops/desk-1/revoke', SESSION)
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ revoked: true, agent: 'geri', restartAgents: [] })
    // The revoke took the desktop from the holder, not only the lease.
    expect((await call('GET', '/api/desktops', SESSION)).json().desktops[0].allowedAgents).toEqual([])
    expect(getDb().prepare('SELECT end_reason FROM desktop_leases').get()).toEqual({ end_reason: 'revoked' })
    expect((await call('POST', '/api/desktops/desk-1/revoke', SESSION)).json()).toEqual({ revoked: false })
    expect((await call('POST', '/api/desktops/nope/revoke', SESSION)).status).toBe(404)
  })

  it('the sweep ends every lease at or past its expiry and nothing else, and returns the count', async () => {
    await create({ allowedAgents: ['geri'] })
    await create({ id: 'desk-2', allowedAgents: ['dani'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })
    await call('POST', '/api/desktops/desk-2/lease', ownToken('dani'), { ttlSeconds: 600 })
    nowMs += 59_000
    expect(sweepExpiredDesktopLeases()).toBe(0)
    nowMs += 1_000
    expect(sweepExpiredDesktopLeases()).toBe(1)
    expect(getDb().prepare('SELECT desktop_id, end_reason FROM desktop_leases ORDER BY id').all()).toEqual([
      { desktop_id: 'desk-1', end_reason: 'expired' },
      { desktop_id: 'desk-2', end_reason: null },
    ])
    expect(sweepExpiredDesktopLeases()).toBe(0)
  })
})

describe('the list: the owner sees all, an agent only the desktops that allow it, never the endpoint', () => {
  it('the owner sees every desktop with its allowed agents and the live lease', async () => {
    await create({ allowedAgents: ['geri'] })
    await create({ id: 'desk-0', label: 'Lab', allowedAgents: [] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 600 })
    const list = (await call('GET', '/api/desktops', SESSION)).json().desktops as Array<Record<string, any>>
    expect(list.map((d) => d.id)).toEqual(['desk-0', 'desk-1'])
    expect(list[1]).toEqual({
      id: 'desk-1', label: 'Office PC', allowedAgents: ['geri'], disabled: false, hasEndpoint: true, hasBearerKey: false,
      lease: { agent: 'geri', createdAt: nowSec(), expiresAt: nowSec() + 600 }, createdAt: nowSec(), updatedAt: nowSec(),
    })
    expect(list[0].lease).toBeNull()
  })

  it('an expired lease shows as no lease', async () => {
    await create({ allowedAgents: ['geri'] })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })
    nowMs += 60_000
    expect((await call('GET', '/api/desktops', SESSION)).json().desktops[0].lease).toBeNull()
  })

  it.each([['its own token', ownToken('geri')], ['an X-Agent-Id claim', claims('geri')]])('an agent (%s) sees only its desktops, without the allowed agents', async (_l, auth) => {
    await create({ allowedAgents: ['geri'] })
    await create({ id: 'desk-2', allowedAgents: ['dani'] })
    const list = (await call('GET', '/api/desktops', auth)).json().desktops as Array<Record<string, any>>
    expect(list).toEqual([{ id: 'desk-1', label: 'Office PC', disabled: false, lease: null }])
  })

  it('a caller that names no agent and is not the owner gets an empty list', async () => {
    await create({ allowedAgents: ['geri'] })
    expect((await call('GET', '/api/desktops', TOKEN)).json()).toEqual({ desktops: [] })
  })

  it('the endpoint is in no answer, no log line and no audit row', async () => {
    const texts: string[] = []
    texts.push((await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT, allowedAgents: ['geri'] })).text)
    texts.push((await call('GET', '/api/desktops', SESSION)).text)
    texts.push((await call('GET', '/api/desktops', ownToken('geri'))).text)
    texts.push((await call('PATCH', '/api/desktops/desk-1', SESSION, { endpointUrl: ENDPOINT + 'x' })).text)
    const leased = (await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'))).text
    texts.push(leased)
    const released = await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, JSON.parse(leased).leaseKey)
    expect(released.status).toBe(200)
    texts.push(released.text)
    texts.push((await call('POST', '/api/desktops', SESSION, { id: 'desk-1', endpointUrl: ENDPOINT })).text)
    for (const t of texts) {
      expect(t).not.toContain(ENDPOINT_MARK)
      expect(t).not.toContain('desk-1.example.net')
    }
    expect(h.logs.join('\n')).not.toContain(ENDPOINT_MARK)
    expect(h.logs.join('\n')).not.toContain('desk-1.example.net')
    const rows = JSON.stringify(listActionLog(1000))
    expect(rows).not.toContain(ENDPOINT_MARK)
    expect(rows).not.toContain('desk-1.example.net')
  })
})

describe('every step is an audit row', () => {
  it('create, update, lease, renew, refusals, release, revoke, expiry and delete each write one row with the desktop and the agent', async () => {
    await create({ allowedAgents: ['geri', 'dani'] })
    await call('PATCH', '/api/desktops/desk-1', SESSION, { label: 'x' })
    const key = (await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })).json().leaseKey as string
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'))
    await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, key)
    await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'), { ttlSeconds: 60 })
    await call('POST', '/api/desktops/desk-1/revoke', SESSION)
    await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 })
    nowMs += 60_000
    sweepExpiredDesktopLeases()
    await call('DELETE', '/api/desktops/desk-1', SESSION)
    expect(auditTypes()).toEqual([
      'desktop.create', 'desktop.update', 'desktop.lease', 'desktop.renew', 'desktop.lease_refused', 'desktop.release',
      'desktop.lease', 'desktop.revoke', 'desktop.lease', 'desktop.expired', 'desktop.delete',
    ])
    for (const r of audit()) expect(JSON.parse(r.keys)).toMatchObject({ desktop: 'desk-1' })
    const byType = (t: string) => audit().filter((r) => r.type === t)
    expect(byType('desktop.lease').map((r) => r.agent_id)).toEqual(['geri', 'dani', 'geri'])
    expect(byType('desktop.lease_refused').map((r) => [r.agent_id, JSON.parse(r.keys).reason])).toEqual([['dani', 'busy']])
    expect(byType('desktop.revoke').map((r) => JSON.parse(r.keys).agent)).toEqual(['dani'])
    expect(byType('desktop.expired').map((r) => JSON.parse(r.keys).agent)).toEqual(['geri'])
  })

  it('a not-allowed and a disabled refusal are audit rows too', async () => {
    await create({ allowedAgents: ['geri'] })
    await create({ id: 'desk-2', allowedAgents: ['geri'], disabled: true })
    await call('POST', '/api/desktops/desk-1/lease', ownToken('dani'))
    await call('POST', '/api/desktops/desk-2/lease', ownToken('geri'))
    expect(audit().filter((r) => r.type === 'desktop.lease_refused').map((r) => [r.agent_id, JSON.parse(r.keys).reason])).toEqual([
      ['dani', 'not_allowed'], ['geri', 'disabled'],
    ])
  })
})

describe('the floor and the agent-token allowlist', () => {
  it('a desktop endpoint secret id is never agent-readable, whatever the case; the web-login floor stays', () => {
    for (const id of ['desktop-endpoint-desk-1', 'DESKTOP-ENDPOINT-x', ' desktop-endpoint-x']) {
      expect(isDesktopSecretId(id)).toBe(true)
      expect(isAgentReadableDecodedVaultId(id)).toBe(false)
      expect(isAgentAllowed(`/api/vault/${encodeURIComponent(id.trim())}`, 'GET', 'geri', () => ({ [id.trim()]: ['geri'] }))).toBe(false)
    }
    expect(isDesktopSecretId('desktop-endpoints')).toBe(false)
    expect(isDesktopSecretId('my-desktop-endpoint-x')).toBe(false)
    expect(isWebLoginSecretId('web-login-x')).toBe(true)
    expect(isAgentReadableDecodedVaultId('web-login-x')).toBe(false)
  })

  it('a sub-agent token may list, lease and release, and nothing else here', () => {
    expect(isAgentAllowed('/api/desktops', 'GET', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/desktops/desk-1/lease', 'POST', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/desktops/desk-1/release', 'POST', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/desktops', 'POST', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1', 'GET', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1', 'PATCH', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1', 'DELETE', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1/revoke', 'POST', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1/lease', 'GET', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/Desk_1/lease', 'POST', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1/lease/x', 'POST', 'geri')).toBe(false)
  })
})
