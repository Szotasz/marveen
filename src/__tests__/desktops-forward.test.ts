// DESKTOPLEASE1206 phase 3a (fa92ef22: the lease key): a leasing agent reaches the leased desktop's
// MCP endpoint only through the dashboard. Pinned: a granted lease answers a random lease key ONCE (the database keeps
// only its sha256), a renewal answers none; release, tools and call need that key in X-Desktop-Lease-Key; an own agent
// token must also be the holder's name. Every check runs on every call, before the vault is read and before anything is
// forwarded: the holder (an expired or revoked lease is none), the key, the disabled flag and the allowed agents as they
// are NOW. The endpoint, the arguments, the result and the key are in no answer, log line or audit row; every
// forwarded call and every refusal that names a desktop and an agent is one audit row.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import type { RouteContext } from '../web/routes/types.js'

const h = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  reads: [] as string[],
  logs: [] as string[],
  agents: ['geri', 'dani'],
}))

vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  setSecret: (id: string, _label: string, value: string) => { h.vault.set(id, value) },
  getSecret: (id: string) => { h.reads.push(id); return h.vault.get(id) ?? null },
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
const { desktopDeps, desktopSecretId } = await import('../web/desktops.js')
const { desktopForwardDeps, DESKTOP_FORWARD_TIMEOUT_MS, DESKTOP_FORWARD_MAX_BYTES } = await import('../web/desktop-forward.js')
const { desktopMcpDeps } = await import('../web/desktop-mcp.js')
const { isAgentAllowed } = await import('../web/auth-gate.js')

const ENDPOINT = 'https://desk-1.example.net:8443/mcp?token=' + 'Dk7-endpoint-' + 'r9Qa'
const ENDPOINT_MARK = 'Dk7-endpoint-r9Qa'
const ARG_MARK = 'Pw-arg-' + '77x'
const RESULT_MARK = 'Res-' + 'screen-91'
const TOKEN: RouteContext['auth'] = { kind: 'token' }
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const claims = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent })
const ownToken = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent, tokenAgent: agent })
const KEY_RE = /^[A-Za-z0-9_-]{43}$/

let nowMs = Date.UTC(2026, 11, 7, 1, 0, 0)
const nowSec = () => Math.floor(nowMs / 1000)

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
  return { status: out.status || 200, text: out.body, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

type AuditRow = { id: number; type: string; agent_id: string | null; keys: string; summary: string }
const audit = () => getDb().prepare("SELECT id, type, agent_id, keys, summary FROM action_log WHERE type LIKE 'desktop.%' ORDER BY id").all() as AuditRow[]

const forwarded: Array<{ endpoint: string; op: unknown; opts: unknown }> = []
let answer: (op: any) => Promise<unknown> = async () => ({ ok: true, value: [] })

async function create(id = 'desk-1', allowedAgents = ['geri', 'dani']) {
  const r = await call('POST', '/api/desktops', SESSION, { id, endpointUrl: ENDPOINT, allowedAgents })
  expect(r.status).toBe(201)
}
async function lease(agent: string, auth = ownToken(agent), id = 'desk-1'): Promise<string> {
  const r = await call('POST', `/api/desktops/${id}/lease`, auth, {})
  expect(r.status).toBe(201)
  return r.json().leaseKey
}
/** From here on, only reads and forwards made by the call under test count. */
function mark() { h.reads.length = 0; forwarded.length = 0 }

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM desktops; DELETE FROM desktop_leases; DELETE FROM action_log')
  h.vault.clear(); h.reads.length = 0; h.logs.length = 0
  forwarded.length = 0
  nowMs = Date.UTC(2026, 11, 7, 1, 0, 0)
  desktopDeps.now = () => nowMs
  desktopMcpDeps.sync = () => []
  answer =async (op: any) => op.kind === 'tools'
    ? { ok: true, value: [{ name: 'click', inputSchema: { type: 'object' } }] }
    : { ok: true, value: { content: [{ type: 'text', text: RESULT_MARK }] } }
  desktopForwardDeps.forward = (async (endpoint: string, op: unknown, opts: unknown) => {
    forwarded.push({ endpoint, op, opts })
    return answer(op)
  }) as typeof desktopForwardDeps.forward
})

describe('the lease key', () => {
  it('a granted lease answers a random key once; the database keeps only its sha256; a renewal answers no key', async () => {
    await create()
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    expect(r.status).toBe(201)
    const key = r.json().leaseKey
    expect(key).toMatch(KEY_RE)
    const row = getDb().prepare('SELECT * FROM desktop_leases').get() as Record<string, unknown>
    expect(row.key_hash).toBe(createHash('sha256').update(key).digest('hex'))
    expect(JSON.stringify(row)).not.toContain(key)
    const renew = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    expect(renew.status).toBe(200)
    expect(renew.json().renewed).toBe(true)
    expect('leaseKey' in renew.json()).toBe(false)
    // A later grant gets a different key.
    expect((await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, key)).status).toBe(200)
    const again = await lease('geri')
    expect(again).toMatch(KEY_RE)
    expect(again).not.toBe(key)
  })

  it('release needs the key: none or a wrong one is 403 bad_lease_key and the lease stays; the right one ends it', async () => {
    await create()
    const key = await lease('geri')
    for (const k of [undefined, '', 'x'.repeat(43), key.slice(0, 42), key + 'A']) {
      const r = await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, k)
      expect(r.status, String(k)).toBe(403)
      expect(r.json().code).toBe('bad_lease_key')
    }
    expect(getDb().prepare('SELECT ended_at FROM desktop_leases').get()).toEqual({ ended_at: null })
    // Not the holder: still 409 not_holder, checked before the key.
    expect((await call('POST', '/api/desktops/desk-1/release', ownToken('dani'), undefined, key)).json().code).toBe('not_holder')
    const r = await call('POST', '/api/desktops/desk-1/release', claims('geri'), undefined, key)
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ released: true })
  })

  it('a key from another desktop does not open this one', async () => {
    await create('desk-1'); await create('desk-2')
    await lease('geri', ownToken('geri'), 'desk-1')
    const other = await lease('geri', ownToken('geri'), 'desk-2')
    mark()
    const r = await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, other)
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('bad_lease_key')
    expect(forwarded).toHaveLength(0)
  })

  it('a live lease without a usable key hash (granted before the key existed, or damaged) opens nothing: 403 bad_lease_key, the lease stays', async () => {
    await create()
    const key = await lease('geri')
    for (const stored of [null, 'zz', createHash('sha256').update(key).digest('hex').slice(0, 63)]) {
      getDb().prepare('UPDATE desktop_leases SET key_hash = ?').run(stored)
      for (const k of [key, 'x'.repeat(43)]) {
        mark()
        for (const r of [
          await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, k),
          await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click' }, k),
          await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, k),
        ]) {
          expect(r.status, String(stored)).toBe(403)
          expect(r.json().code).toBe('bad_lease_key')
        }
        expect(forwarded).toHaveLength(0)
      }
    }
    expect(getDb().prepare('SELECT ended_at FROM desktop_leases').get()).toEqual({ ended_at: null })
  })
})

describe('tools and call forward to the leased desktop', () => {
  it('tools: the endpoint from the vault, the op, the bounds; the answer is the tool list', async () => {
    await create()
    const key = await lease('geri')
    mark()
    const r = await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ tools: [{ name: 'click', inputSchema: { type: 'object' } }] })
    expect(forwarded).toEqual([{ endpoint: ENDPOINT, op: { kind: 'tools' }, opts: { timeoutMs: DESKTOP_FORWARD_TIMEOUT_MS, maxBytes: DESKTOP_FORWARD_MAX_BYTES } }])
    expect(h.reads).toEqual([desktopSecretId('desk-1')])
  })

  it('call: the tool name and the arguments go through, absent arguments are {}; the answer is the result; a claimed name with the key works', async () => {
    await create()
    const key = await lease('geri', claims('geri'))
    mark()
    const r = await call('POST', '/api/desktops/desk-1/call', claims('geri'), { name: 'click', arguments: { x: 1, note: ARG_MARK } }, key)
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ result: { content: [{ type: 'text', text: RESULT_MARK }] } })
    expect(forwarded[0]!.op).toEqual({ kind: 'call', name: 'click', args: { x: 1, note: ARG_MARK } })
    await call('POST', '/api/desktops/desk-1/call', claims('geri'), { name: 'screenshot' }, key)
    expect(forwarded[1]!.op).toEqual({ kind: 'call', name: 'screenshot', args: {} })
  })

  it('the upstream outcome: a timeout is 504, an error or an oversize answer 502, a throw 502; never the upstream text', async () => {
    await create()
    const key = await lease('geri')
    const cases: Array<[unknown, number, string]> = [
      [{ ok: false, code: 'upstream_timeout' }, 504, 'upstream_timeout'],
      [{ ok: false, code: 'upstream_error' }, 502, 'upstream_error'],
      [{ ok: false, code: 'too_large' }, 502, 'too_large'],
    ]
    for (const [out, status, code] of cases) {
      answer = async () => out
      const r = await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click' }, key)
      expect(r.status, code).toBe(status)
      expect(r.json().code).toBe(code)
    }
    answer = async () => { throw new Error(`connect ECONNREFUSED ${ENDPOINT}`) }
    const r = await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click' }, key)
    expect(r.status).toBe(502)
    expect(r.json().code).toBe('upstream_error')
    expect(r.text).not.toContain(ENDPOINT_MARK)
    expect(h.logs.join('\n')).not.toContain(ENDPOINT_MARK)
  })
})

describe('every check, on every call, before the vault is read and before anything is forwarded', () => {
  const both = (key: string | undefined, auth: RouteContext['auth'], body: unknown = { name: 'click' }) => [
    () => call('POST', '/api/desktops/desk-1/tools', auth, undefined, key),
    () => call('POST', '/api/desktops/desk-1/call', auth, body, key),
  ]
  async function refused(runs: Array<() => Promise<{ status: number; json: () => Record<string, any> }>>, status: number, code: string) {
    for (const run of runs) {
      mark()
      const r = await run()
      expect(r.status, code).toBe(status)
      expect(r.json().code).toBe(code)
      expect(h.reads, code).toEqual([])
      expect(forwarded, code).toHaveLength(0)
    }
  }

  it('no agent named: 403 agent_required; an unknown desktop or a path id that is not one: 404', async () => {
    await create()
    const key = await lease('geri')
    await refused(both(key, TOKEN), 403, 'agent_required')
    await refused([() => call('POST', '/api/desktops/nope/tools', ownToken('geri'), undefined, key)], 404, 'not_found')
    await refused([() => call('POST', '/api/desktops/NOPE/call', ownToken('geri'), { name: 'click' }, key)], 404, 'not_found')
  })

  it('only the holder: no lease, another holder, or an own token of another agent with the holder\'s key is 403 not_holder', async () => {
    await create()
    await refused(both('x'.repeat(43), ownToken('geri')), 403, 'not_holder')
    const key = await lease('geri')
    await refused(both(key, ownToken('dani')), 403, 'not_holder')
    // An own token is the identity: its name must be the holder's, whatever the key.
    await refused(both(key, { kind: 'token', agent: 'geri', tokenAgent: 'dani' }), 403, 'not_holder')
  })

  it('the holder without the key, or with a wrong one: 403 bad_lease_key', async () => {
    await create()
    const key = await lease('geri')
    await refused(both(undefined, ownToken('geri')), 403, 'bad_lease_key')
    await refused(both(key.slice(0, 42) + (key.endsWith('A') ? 'B' : 'A'), ownToken('geri')), 403, 'bad_lease_key')
  })

  it('the clock and the owner act at the next call: an expired lease and a revoked one are 403 not_holder', async () => {
    await create()
    let key = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 }).then((r) => r.json().leaseKey as string)
    nowMs += 60_000
    await refused(both(key, ownToken('geri')), 403, 'not_holder')
    key = await lease('geri')
    expect((await call('POST', '/api/desktops/desk-1/revoke', SESSION)).json().revoked).toBe(true)
    await refused(both(key, ownToken('geri')), 403, 'not_holder')
  })

  it('the owner\'s changes during a lease act at the next call: disabled is 403 disabled, no longer allowed is 403 not_allowed', async () => {
    await create()
    const key = await lease('geri')
    expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { disabled: true })).status).toBe(200)
    await refused(both(key, ownToken('geri')), 403, 'disabled')
    expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { disabled: false, allowedAgents: ['dani'] })).status).toBe(200)
    await refused(both(key, ownToken('geri')), 403, 'not_allowed')
  })

  // A call whose body is still arriving has passed the checks once; the route waits for the body, so the checks run
  // again once it is in, before the vault is read: a change by the owner or the clock during the upload acts on it.
  async function held(auth: RouteContext['auth'], key: string) {
    const req = new PassThrough()
    ;(req as unknown as http.IncomingMessage).headers = { 'content-type': 'application/json', 'x-desktop-lease-key': key }
    const out = { status: 0, body: '' }
    const res = {
      writeHead(s: number) { out.status = s; return res },
      setHeader() {},
      end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString() },
    }
    const url = new URL('http://127.0.0.1:3420/api/desktops/desk-1/call')
    const done = tryHandleDesktops({ req: req as unknown as http.IncomingMessage, res: res as unknown as http.ServerResponse, path: url.pathname, method: 'POST', url, auth, fedPeer: null })
    for (let i = 0; i < 5; i++) await new Promise<void>((ok) => setImmediate(ok))
    req.write('{"name":"cli')
    for (let i = 0; i < 5; i++) await new Promise<void>((ok) => setImmediate(ok))
    expect(out.status, 'nothing is answered before the body is in').toBe(0)
    expect(out.body).toBe('')
    return async () => {
      req.end(`ck","arguments":{"note":"${ARG_MARK}"}}`)
      expect(await done).toBe(true)
      return { status: out.status || 200, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
    }
  }

  it('a call whose body arrives slowly is forwarded when nothing changed meanwhile (the control of the next test)', async () => {
    await create()
    const key = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 }).then((r) => r.json().leaseKey as string)
    mark()
    const finish = await held(ownToken('geri'), key)
    expect(h.reads).toEqual([])
    const r = await finish()
    expect(r.status).toBe(200)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]!.op).toEqual({ kind: 'call', name: 'click', args: { note: ARG_MARK } })
    expect(h.reads).toEqual([desktopSecretId('desk-1')])
  })

  it('a call whose body is still arriving is checked again once it is in: revoked, expired, taken over, disabled, no longer allowed, deleted', async () => {
    const cases: Array<[string, () => Promise<void>, number, string]> = [
      ['revoked', async () => { expect((await call('POST', '/api/desktops/desk-1/revoke', SESSION)).json().revoked).toBe(true) }, 403, 'not_holder'],
      ['expired', async () => { nowMs += 60_000 }, 403, 'not_holder'],
      ['taken over', async () => { nowMs += 60_000; await lease('dani') }, 403, 'not_holder'],
      ['disabled', async () => { expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { disabled: true })).status).toBe(200) }, 403, 'disabled'],
      ['no longer allowed', async () => { expect((await call('PATCH', '/api/desktops/desk-1', SESSION, { allowedAgents: ['dani'] })).status).toBe(200) }, 403, 'not_allowed'],
      ['deleted', async () => { expect((await call('DELETE', '/api/desktops/desk-1', SESSION)).json().deleted).toBe(true) }, 404, 'not_found'],
    ]
    for (const [what, change, status, code] of cases) {
      getDb().exec('DELETE FROM desktops; DELETE FROM desktop_leases')
      h.vault.clear()
      nowMs = Date.UTC(2026, 11, 7, 1, 0, 0)
      await create()
      const key = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), { ttlSeconds: 60 }).then((r) => r.json().leaseKey as string)
      const finish = await held(ownToken('geri'), key)
      await change()
      mark()
      const r = await finish()
      expect(r.status, what).toBe(status)
      expect(r.json().code, what).toBe(code)
      expect(h.reads, what).toEqual([])
      expect(forwarded, what).toHaveLength(0)
    }
  })

  it('a bad call body is 400 after the holder checks: bad_json, bad_tool, bad_arguments', async () => {
    await create()
    const key = await lease('geri')
    const callWith = (body: unknown) => () => call('POST', '/api/desktops/desk-1/call', ownToken('geri'), body, key)
    await refused([callWith('{not json'), callWith('[]')], 400, 'bad_json')
    await refused([callWith({}), callWith({ name: '' }), callWith({ name: '   ' }), callWith({ name: 7 }), callWith({ name: 'x'.repeat(201) })], 400, 'bad_tool')
    await refused([callWith({ name: 'click', arguments: [] }), callWith({ name: 'click', arguments: 'x' }), callWith({ name: 'click', arguments: null })], 400, 'bad_arguments')
    // The holder checks come first: a non-holder with a bad body is refused as a non-holder.
    await refused([() => call('POST', '/api/desktops/desk-1/call', ownToken('dani'), '{not json', key)], 403, 'not_holder')
  })

  it('only POST: any other method is 405 before anything else', async () => {
    await create()
    const key = await lease('geri')
    for (const m of ['GET', 'PUT', 'DELETE']) {
      await refused([() => call(m, '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)], 405, 'method_not_allowed')
      await refused([() => call(m, '/api/desktops/desk-1/call', ownToken('geri'), undefined, key)], 405, 'method_not_allowed')
    }
  })

  it('an unknown sub-path under a desktop is 405 for every method, even for the owner: nothing is changed or deleted', async () => {
    await create()
    const key = await lease('geri')
    for (const m of ['GET', 'POST', 'PATCH', 'DELETE']) {
      mark()
      const r = await call(m, '/api/desktops/desk-1/nope', SESSION, m === 'PATCH' ? { disabled: true } : {}, key)
      expect(r.status, m).toBe(405)
      expect(r.json().code, m).toBe('method_not_allowed')
      expect(forwarded, m).toHaveLength(0)
    }
    const row = getDb().prepare('SELECT disabled FROM desktops WHERE id = ?').get('desk-1') as { disabled: number } | undefined
    expect(row).toEqual({ disabled: 0 })
    expect(h.vault.get(desktopSecretId('desk-1'))).toBe(ENDPOINT)
    expect((await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)).status).toBe(200)
  })

  it('no endpoint in the vault: 409 no_endpoint after one vault read, nothing forwarded', async () => {
    await create()
    const key = await lease('geri')
    h.vault.delete(desktopSecretId('desk-1'))
    mark()
    const r = await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)
    expect(r.status).toBe(409)
    expect(r.json().code).toBe('no_endpoint')
    expect(h.reads).toEqual([desktopSecretId('desk-1')])
    expect(forwarded).toHaveLength(0)
  })
})

describe('audit and secrecy', () => {
  it('one row per forwarded call (op, tool, outcome) and one per refusal that names a desktop and an agent; bad_* and agent_required write none', async () => {
    await create()
    const key = await lease('geri')
    getDb().exec('DELETE FROM action_log')
    await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)
    await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click', arguments: { note: ARG_MARK } }, key)
    answer = async () => ({ ok: false, code: 'upstream_timeout' })
    await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'type' }, key)
    await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click' }, 'x'.repeat(43))
    await call('POST', '/api/desktops/desk-1/tools', ownToken('dani'), undefined, key)
    await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: '' }, key)
    await call('POST', '/api/desktops/desk-1/call', TOKEN, { name: 'click' }, key)
    const rows = audit()
    expect(rows.map((r) => [r.type, r.agent_id])).toEqual([
      ['desktop.tools', 'geri'], ['desktop.call', 'geri'], ['desktop.call', 'geri'],
      ['desktop.call_refused', 'geri'], ['desktop.call_refused', 'dani'],
    ])
    expect(JSON.parse(rows[0]!.keys)).toMatchObject({ desktop: 'desk-1', op: 'tools', outcome: 'ok' })
    expect(JSON.parse(rows[1]!.keys)).toMatchObject({ desktop: 'desk-1', op: 'call', tool: 'click', outcome: 'ok' })
    expect(JSON.parse(rows[2]!.keys)).toMatchObject({ desktop: 'desk-1', op: 'call', tool: 'type', outcome: 'upstream_timeout' })
    expect(JSON.parse(rows[3]!.keys)).toMatchObject({ desktop: 'desk-1', op: 'call', reason: 'bad_lease_key' })
    expect(JSON.parse(rows[4]!.keys)).toMatchObject({ desktop: 'desk-1', op: 'tools', reason: 'not_holder' })
  })

  it('the endpoint, the arguments, the result and the lease key are in no log line and no audit row; the key is in no answer but the lease answer', async () => {
    await create()
    const texts: string[] = []
    const r = await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})
    const key = r.json().leaseKey as string
    texts.push((await call('POST', '/api/desktops/desk-1/lease', ownToken('geri'), {})).text)
    texts.push((await call('GET', '/api/desktops', ownToken('geri'))).text)
    texts.push((await call('GET', '/api/desktops', SESSION)).text)
    texts.push((await call('POST', '/api/desktops/desk-1/tools', ownToken('geri'), undefined, key)).text)
    texts.push((await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click', arguments: { note: ARG_MARK } }, key)).text)
    texts.push((await call('POST', '/api/desktops/desk-1/call', ownToken('geri'), { name: 'click' }, key + 'A')).text)
    texts.push((await call('POST', '/api/desktops/desk-1/release', ownToken('geri'), undefined, key)).text)
    for (const t of texts) {
      expect(t).not.toContain(ENDPOINT_MARK)
      expect(t).not.toContain(key)
    }
    const logs = h.logs.join('\n')
    const rows = JSON.stringify(listActionLog(1000))
    for (const mark of [ENDPOINT_MARK, 'desk-1.example.net', ARG_MARK, RESULT_MARK, key]) {
      expect(logs, mark).not.toContain(mark)
      expect(rows, mark).not.toContain(mark)
    }
  })
})

describe('the agent-token allowlist', () => {
  it('opens POST tools and call on a desktop, nothing more', () => {
    expect(isAgentAllowed('/api/desktops/desk-1/tools', 'POST', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/desktops/desk-1/call', 'POST', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/desktops/desk-1/tools', 'GET', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1/call', 'GET', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1/calls', 'POST', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/desktops/desk-1/revoke', 'POST', 'geri')).toBe(false)
  })
})
