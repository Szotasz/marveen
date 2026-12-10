// VAULTLOGIN1112: the web-logins vault sub-resource and the vault-login route, with the browser and the filler
// stubbed. What is pinned: an entry allows nobody until the owner names an agent; writes are the owner's; the
// password never comes back (list, create answer, login answer, log lines); a wrong password, and an unknown outcome
// after the submit (VAULTUNKNOWNLOCK1129), lock the entry until the owner unlocks it; a site's non-answer before the submit,
// and a 2fa, cool the entry down; the MCP output folder is emptied of what the call window wrote; every generic vault
// path refuses the web-login password.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, writeFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

const { initDatabase, getDb, getDashboardUser, createDashboardUser } = await import('../db.js')
const { tryHandleVaultWebLogins, webLoginDeps } = await import('../web/routes/vault-web-logins.js')
const { _clearSessionCacheForTest, createSession } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME, isAgentAllowed } = await import('../web/auth-gate.js')
const { isAgentReadableDecodedVaultId, isWebLoginSecretId } = await import('../web/vault-acl.js')

const SECRET = 'S3cret-web-pass-' + 'q7Zx'
const TOKEN: RouteContext['auth'] = { kind: 'token' }
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const claims = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent })
const ownToken = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent, tokenAgent: agent })

async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(raw) as unknown as http.IncomingMessage
  req.headers = { 'content-type': 'application/json', ...headers }
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString() },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await tryHandleVaultWebLogins({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })).toBe(true)
  return { status: out.status || 200, text: out.body, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

let fills: Array<Record<string, unknown>> = []
let nextOutcome = 'success'
let nextSubmitted = false
let outDir = ''
let duringFill: (() => void) | null = null

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM vault_web_logins; DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  h.vault.clear(); h.logs.length = 0
  fills = []; nextOutcome = 'success'; nextSubmitted = false; duringFill = null
  outDir = mkdtempSync(join(tmpdir(), 'vl-out-'))
  webLoginDeps.ensureBrowser = async () => 'http://127.0.0.1:9400'
  webLoginDeps.fill = async (req) => { fills.push({ ...req }); duringFill?.(); return { outcome: nextOutcome as never, submitted: nextSubmitted } }
  webLoginDeps.outputDir = () => outDir
  webLoginDeps.syncMcp = async () => []
  webLoginDeps.secondSweepDelayMs = 60
})

async function create(extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://shop.example.com', username: 'owner@example.com', password: SECRET, ...extra })
  expect(r.status).toBe(201)
  return r.json().login as Record<string, any>
}

describe('an entry allows nobody until the owner names an agent', () => {
  it('a new entry has an empty allowedAgents list, and no agent can log in with it', async () => {
    const e = await create()
    expect(e.allowedAgents).toEqual([])
    for (const agent of h.agents) {
      const r = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims(agent))
      expect(r.status).toBe(403)
      expect(r.json().outcome).toBe('not-allowed')
    }
    expect(fills).toHaveLength(0)
  })

  it('a listed agent logs in; another agent is still refused', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('dani'))).status).toBe(403)
    const r = await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'))
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ outcome: 'success' })
    expect(fills).toHaveLength(1)
    expect(fills[0]).toMatchObject({ origin: 'https://shop.example.com', loginUrl: 'https://shop.example.com/', username: 'owner@example.com', password: SECRET })
  })

  it('a caller that names no agent is refused (the login happens in a named agent\'s browser)', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    for (const auth of [TOKEN, SESSION]) {
      expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, auth)).status).toBe(403)
    }
    expect(fills).toHaveLength(0)
  })
})

describe('writes are the owner\'s', () => {
  const ownerCookie = (): string => {
    const u = getDashboardUser('owner') ?? createDashboardUser('owner', 'x-not-a-real-hash')
    return `${SESSION_COOKIE_NAME}=${createSession({ userId: u.id, username: u.username })}`
  }
  it.each([
    ['POST', '/api/vault/web-logins'],
    ['PUT', '/api/vault/web-logins/shop-example-com'],
    ['DELETE', '/api/vault/web-logins/shop-example-com'],
    ['POST', '/api/vault/web-logins/shop-example-com/unlock'],
  ])('%s %s: the access token and a sub-agent token get 403 before the body is read', async (method, path) => {
    const r = await call(method, path, TOKEN, '{not json')
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('owner_session_required')
    expect((await call(method, path, ownToken('geri'), '{}', { cookie: ownerCookie() })).status).toBe(403)
  })
})

describe('the password never comes back', () => {
  it('not in the create answer, the list, the login answer, or any log line; the username is not logged either', async () => {
    const created = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://shop.example.com', username: 'owner@example.com', password: SECRET, allowedAgents: ['geri'] })
    const id = created.json().login.id as string
    const list = await call('GET', '/api/vault/web-logins', TOKEN)
    const login = await call('POST', `/api/vault/web-logins/${id}/login`, claims('geri'))
    for (const t of [created.text, list.text, login.text]) expect(t).not.toContain(SECRET)
    expect(h.logs.join('\n')).not.toContain(SECRET)
    expect(h.logs.filter((l) => l.includes('vault-web-login')).join('\n')).not.toContain('owner@example.com')
    expect(h.vault.get(`web-login-${id}`)).toBe(SECRET)
  })
})

describe('attempt rules', () => {
  it('a wrong password locks the entry: no second try until the owner unlocks it', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    nextOutcome = 'wrong'
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('wrong')
    nextOutcome = 'success'
    const again = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(again.status).toBe(423)
    expect(again.json().outcome).toBe('locked')
    expect(fills).toHaveLength(1)
    expect((await call('POST', `/api/vault/web-logins/${e.id}/unlock`, claims('geri'))).status).toBe(403)
    expect((await call('POST', `/api/vault/web-logins/${e.id}/unlock`, SESSION)).status).toBe(200)
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('success')
  })

  it('an unknown outcome after the submit locks the entry like a wrong password; after the owner\'s unlock it may try again once the cool-down is over', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    nextOutcome = 'unknown'; nextSubmitted = true
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('unknown')
    nextOutcome = 'success'
    const again = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(again.status).toBe(423)
    expect(again.json().outcome).toBe('locked')
    expect(fills).toHaveLength(1)
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].locked).toBe(true)
    expect((await call('POST', `/api/vault/web-logins/${e.id}/unlock`, SESSION)).status).toBe(200)
    // The unlock lifts the lock only: the unknown outcome's 15-minute cool-down still runs out first.
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).status).toBe(429)
    getDb().prepare('UPDATE vault_web_logins SET last_attempt_at = last_attempt_at - ? WHERE id = ?').run(15 * 60, e.id)
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('success')
    expect(fills).toHaveLength(2)
  })

  // VAULTFILLLOCK1130 (Dani 87245): the page left its origin after the password was typed; it may have taken the value.
  it('an origin change after the password was typed locks the entry like a wrong password', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    nextOutcome = 'origin-mismatch'; nextSubmitted = true
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('origin-mismatch')
    nextOutcome = 'success'
    const again = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(again.status).toBe(423)
    expect(again.json().outcome).toBe('locked')
    expect(fills).toHaveLength(1)
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].locked).toBe(true)
  })

  it.each([
    ['unknown', false, 'an unknown outcome before the submit'],
    ['2fa', true, 'a 2fa after the submit (the owner is typing the code)'],
    ['2fa', false, 'a 2fa after the username step'],
    ['origin-mismatch', false, 'an origin change before the password was typed (VAULTFILLLOCK1130)'],
  ] as Array<[string, boolean, string]>)('%s with submitted=%s: a cool-down, no lock (%s)', async (o, sub) => {
    const e = await create({ allowedAgents: ['geri'] })
    nextOutcome = o; nextSubmitted = sub
    await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    const again = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(again.status).toBe(429)
    expect(again.json().outcome).toBe('cooldown')
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].locked).toBe(false)
  })

  it('a new password lifts the lock', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    nextOutcome = 'wrong'
    await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect((await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { password: 'another-one' })).json().login.locked).toBe(false)
    expect(h.vault.get(`web-login-${e.id}`)).toBe('another-one')
  })

  it.each(['2fa', 'unknown', 'origin-mismatch', 'no-form'])('%s: a second try within 15 minutes is refused', async (o) => {
    const e = await create({ allowedAgents: ['geri'] })
    nextOutcome = o
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe(o)
    const again = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(again.status).toBe(429)
    expect(fills).toHaveLength(1)
  })

  it('a browser that did not start is not the site\'s answer: no cool-down', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    webLoginDeps.ensureBrowser = async () => null
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('browser-unavailable')
    webLoginDeps.ensureBrowser = async () => 'http://127.0.0.1:9400'
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json().outcome).toBe('success')
  })
})

describe('the MCP output folder after a login', () => {
  it('what was written during the call is gone before the answer; an older file stays', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    const old = join(outDir, 'page-old.yml')
    writeFileSync(old, 'old snapshot')
    const past = new Date(Date.now() - 10 * 60_000)
    utimesSync(old, past, past)
    const during = join(outDir, 'page-during.yml')
    duringFill = () => writeFileSync(during, `textbox "Password": ${SECRET}`)
    await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(existsSync(during)).toBe(false)
    expect(existsSync(old)).toBe(true)
  })

  it('the folder is emptied of the call window even when the filler throws', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    const during = join(outDir, 'page-during.yml')
    webLoginDeps.fill = async () => { writeFileSync(during, SECRET); throw new Error(`boom ${SECRET}`) }
    const r = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(r.json()).toEqual({ outcome: 'unknown' })
    expect(existsSync(during)).toBe(false)
    expect(r.text + h.logs.join('\n')).not.toContain(SECRET)
    // Our own failure is not a submit: a cool-down, not a lock.
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].locked).toBe(false)
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).status).toBe(429)
  })
})

describe('the list: the owner sees all, an agent only its own entries, without the account (N2)', () => {
  it('the owner sees every entry with its username', async () => {
    await create({ allowedAgents: ['geri'] })
    await create({ origin: 'https://other.example.com', allowedAgents: ['dani'] })
    const r = (await call('GET', '/api/vault/web-logins', SESSION)).json().logins as Array<Record<string, unknown>>
    expect(r.map((e) => e.origin).sort()).toEqual(['https://other.example.com', 'https://shop.example.com'])
    expect(r.every((e) => e.username === 'owner@example.com')).toBe(true)
  })

  it.each([['its own token', ownToken('geri')], ['an X-Agent-Id claim', claims('geri')]])('an agent (%s) sees only the entries that allow it, with no username or selectors', async (_l, auth) => {
    const mine = await create({ allowedAgents: ['geri'], userSelector: '#u' })
    await create({ origin: 'https://other.example.com', allowedAgents: ['dani'] })
    await create({ origin: 'https://nobody.example.com' })
    const r = await call('GET', '/api/vault/web-logins', auth)
    const logins = r.json().logins as Array<Record<string, unknown>>
    expect(logins.map((e) => e.id)).toEqual([mine.id])
    expect(Object.keys(logins[0]!).sort()).toEqual(['allowAgentUrl', 'id', 'keepOpenOnSuccess', 'lastAttemptAt', 'lastResult', 'locked', 'loginUrl', 'origin'])
    expect(r.text).not.toContain('owner@example.com')
  })

  it('a caller that names no agent and is not the owner gets an empty list', async () => {
    await create({ allowedAgents: ['geri'] })
    expect((await call('GET', '/api/vault/web-logins', TOKEN)).json().logins).toEqual([])
  })

  it('COMTEXHELPER1205: the main agent (the shared token naming it) sees every entry with its allowed agents, to delegate; still no username', async () => {
    const { MAIN_AGENT_ID } = await import('../config.js')
    const a = await create({ allowedAgents: ['geri'], userSelector: '#u' })
    const b = await create({ origin: 'https://other.example.com', allowedAgents: ['dani'] })
    const c = await create({ origin: 'https://nobody.example.com' })
    const r = await call('GET', '/api/vault/web-logins', claims(MAIN_AGENT_ID))
    const logins = r.json().logins as Array<Record<string, unknown>>
    expect(logins.map((e) => e.id).sort()).toEqual([a.id, b.id, c.id].sort())
    expect(Object.keys(logins[0]!).sort()).toEqual(['allowedAgents', 'id', 'locked', 'origin'])
    expect(logins.find((e) => e.id === b.id)!.allowedAgents).toEqual(['dani'])
    expect(r.text).not.toContain('owner@example.com')
    expect(r.text).not.toContain('#u')
    // a sub-agent's OWN token cannot get this view by naming the main agent: the token's agent wins
    const own = await call('GET', '/api/vault/web-logins', { kind: 'token', agent: MAIN_AGENT_ID, tokenAgent: 'geri' })
    expect((own.json().logins as Array<Record<string, unknown>>).map((e) => e.id)).toEqual([a.id])
  })
})

describe('the second sweep of the output folder (N4)', () => {
  it('a file written just after the answer is gone after the delay; one written later stays', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    // Both exist BEFORE the second sweep runs: one written inside its window, one stamped after the window ends.
    const late = join(outDir, 'page-late.yml')
    writeFileSync(late, 'a snapshot from inside the window, written late')
    const after = join(outDir, 'page-after.yml')
    writeFileSync(after, 'the agent\'s own snapshot, after the window')
    const future = new Date(Date.now() + 60_000)
    utimesSync(after, future, future)
    await new Promise((r) => setTimeout(r, 200))
    expect(existsSync(late)).toBe(false)
    expect(existsSync(after)).toBe(true)
  })
})

describe('validation', () => {
  it.each([
    [{ origin: 'https://shop.example.com/login' }, 'a path in the origin'],
    [{ origin: 'http://shop.example.com' }, 'plain http off loopback'],
    [{ origin: 'https://user:pw@shop.example.com' }, 'credentials in the origin'],
    [{ loginUrl: 'https://evil.example.net/login' }, 'a login page on another origin'],
    [{ allowedAgents: ['nobody'] }, 'an unknown agent'],
    [{ password: '' }, 'an empty password'],
  ] as Array<[Record<string, unknown>, string]>)('refuses %j (%s)', async (extra, _why) => {
    const r = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://shop.example.com', username: 'u', password: 'p', ...extra })
    expect(r.status).toBe(400)
    expect(h.vault.size).toBe(0)
  })

  it('http on a loopback host is allowed (a local test page)', async () => {
    expect((await call('POST', '/api/vault/web-logins', SESSION, { origin: 'http://127.0.0.1:9341', username: 'u', password: 'p' })).status).toBe(201)
  })

  it('delete removes the password from the vault', async () => {
    const e = await create()
    expect((await call('DELETE', `/api/vault/web-logins/${e.id}`, SESSION)).status).toBe(200)
    expect(h.vault.has(`web-login-${e.id}`)).toBe(false)
  })
})

describe('the floor and the agent-token allowlist', () => {
  it('a web-login secret id is never agent-readable, whatever the case', () => {
    for (const id of ['web-login-shop-example-com', 'WEB-LOGIN-x', ' web-login-x']) {
      expect(isWebLoginSecretId(id)).toBe(true)
      expect(isAgentReadableDecodedVaultId(id)).toBe(false)
    }
    expect(isWebLoginSecretId('web-logins')).toBe(false)
  })

  it('a sub-agent token may list and log in, and nothing else here', () => {
    expect(isAgentAllowed('/api/vault/web-logins', 'GET', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/vault/web-logins/shop-example-com/login', 'POST', 'geri')).toBe(true)
    expect(isAgentAllowed('/api/vault/web-logins', 'POST', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/vault/web-logins/shop-example-com', 'PUT', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/vault/web-logins/shop-example-com/unlock', 'POST', 'geri')).toBe(false)
    expect(isAgentAllowed('/api/vault/web-login-shop-example-com', 'GET', 'geri', () => ({ 'web-login-shop-example-com': ['geri'] }))).toBe(false)
  })
})

describe('the extra field (a company id on the same form)', () => {
  const EXTRA = 'Firm-4711-' + 'k2'
  const extraId = (id: string) => `web-login-${id}.extra`

  it('create: the value goes to the vault, the owner view shows selector, label and hasExtra, never the value', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company', extraLabel: 'Cégazonosító', allowedAgents: ['geri'] })
    expect(e).toMatchObject({ extraSelector: '#company', extraLabel: 'Cégazonosító', hasExtra: true })
    expect(h.vault.get(extraId(e.id))).toBe(EXTRA)
    const owner = await call('GET', '/api/vault/web-logins', SESSION)
    expect(owner.json().logins[0]).toMatchObject({ hasExtra: true, extraSelector: '#company' })
    const agent = await call('GET', '/api/vault/web-logins', claims('geri'))
    expect(Object.keys(agent.json().logins[0]).sort()).toEqual(['allowAgentUrl', 'id', 'keepOpenOnSuccess', 'lastAttemptAt', 'lastResult', 'locked', 'loginUrl', 'origin'])
    for (const t of [owner.text, agent.text, JSON.stringify(e)]) expect(t).not.toContain(EXTRA)
    const login = await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(login.text).not.toContain(EXTRA)
    expect(h.logs.join('\n')).not.toContain(EXTRA)
  })

  it('the login hands the filler the extra selector and value', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company', allowedAgents: ['geri'] })
    await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(fills[0]).toMatchObject({ extra: { selector: '#company', value: EXTRA } })
  })

  it('an entry without one: hasExtra false, the filler gets no extra', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    expect(e).toMatchObject({ hasExtra: false, extraSelector: null, extraLabel: null })
    await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))
    expect(fills[0]!.extra).toBeNull()
  })

  it('an extra selector whose value is missing from the vault: unknown, nothing filled', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company', allowedAgents: ['geri'] })
    h.vault.delete(extraId(e.id))
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, claims('geri'))).json()).toEqual({ outcome: 'unknown' })
    expect(fills).toHaveLength(0)
  })

  it('update: an omitted value keeps the stored one while the selector and label change; a new value replaces it', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company', extraLabel: 'Firma' })
    let r = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { extraSelector: '#firm', extraLabel: 'Company ID' })
    expect(r.json().login).toMatchObject({ extraSelector: '#firm', extraLabel: 'Company ID', hasExtra: true })
    expect(h.vault.get(extraId(e.id))).toBe(EXTRA)
    r = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { extraValue: 'new-firm' })
    expect(r.json().login).toMatchObject({ extraSelector: '#firm', extraLabel: 'Company ID', hasExtra: true })
    expect(h.vault.get(extraId(e.id))).toBe('new-firm')
    // An unrelated update leaves it alone.
    r = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { username: 'someone' })
    expect(r.json().login).toMatchObject({ extraSelector: '#firm', hasExtra: true })
    expect(h.vault.get(extraId(e.id))).toBe('new-firm')
  })

  // Szotasz #3379: the update log line records only whether an extra value was sent, never the value (nor the
  // selector or the label).
  it('the update log line says whether an extra value was sent, never the value', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company', extraLabel: 'Firma' })
    h.logs.length = 0
    expect((await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { extraValue: 'Changed-' + EXTRA })).status).toBe(200)
    expect((await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { username: 'someone' })).status).toBe(200)
    const lines = h.logs.filter((l) => l.includes('vault-web-login-updated'))
    expect(lines).toHaveLength(2)
    const fields = lines.map((l) => (JSON.parse(l.slice(l.indexOf(' ') + 1)) as Array<Record<string, unknown>>)[0]!)
    expect(fields[0]).toEqual({ event: 'vault-web-login-updated', id: e.id, password: false, extra: true })
    expect(fields[1]).toEqual({ event: 'vault-web-login-updated', id: e.id, password: false, extra: false })
    expect(h.logs.join('\n')).not.toContain(EXTRA)
    expect(h.vault.get(extraId(e.id))).toBe('Changed-' + EXTRA)
  })

  it('update: an extra field added to an entry that had none', async () => {
    const e = await create()
    const r = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { extraValue: EXTRA, extraSelector: '#company' })
    expect(r.json().login).toMatchObject({ hasExtra: true, extraSelector: '#company', extraLabel: null })
    expect(h.vault.get(extraId(e.id))).toBe(EXTRA)
  })

  it.each([null, ''])('update: extraValue %j clears the value, the selector and the label', async (v) => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company', extraLabel: 'Firma' })
    const r = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { extraValue: v })
    expect(r.status).toBe(200)
    expect(r.json().login).toMatchObject({ hasExtra: false, extraSelector: null, extraLabel: null })
    expect(h.vault.has(extraId(e.id))).toBe(false)
    expect(h.vault.has(`web-login-${e.id}`)).toBe(true)
  })

  it('delete removes the extra value too', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company' })
    expect((await call('DELETE', `/api/vault/web-logins/${e.id}`, SESSION)).status).toBe(200)
    expect(h.vault.size).toBe(0)
  })

  it.each([
    [{ extraValue: 'x' }, 'a value without a selector'],
    [{ extraValue: 'x', extraSelector: 'a'.repeat(201) }, 'a selector that is too long'],
    [{ extraValue: 'x', extraSelector: '#c', extraLabel: 'l'.repeat(65) }, 'a label that is too long'],
    [{ extraValue: 42, extraSelector: '#c' }, 'a value that is not a string'],
    [{ extraSelector: '#c' }, 'a selector without a value'],
    [{ extraLabel: 'Firma' }, 'a label without a value'],
  ] as Array<[Record<string, unknown>, string]>)('create refuses %j (%s), nothing stored', async (extra, _why) => {
    const r = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://shop.example.com', username: 'u', password: 'p', ...extra })
    expect(r.status).toBe(400)
    expect(h.vault.size).toBe(0)
  })

  it('update refuses emptying the selector while a value stays, and writes nothing (not the password either)', async () => {
    const e = await create({ extraValue: EXTRA, extraSelector: '#company' })
    const r = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { extraSelector: '', password: 'changed' })
    expect(r.status).toBe(400)
    expect(h.vault.get(`web-login-${e.id}`)).toBe(SECRET)
    expect(h.vault.get(extraId(e.id))).toBe(EXTRA)
  })

  it('the extra secret id is a web-login secret: never agent-readable, and no entry id produces it as a password id', async () => {
    const { webLoginExtraSecretId, webLoginSecretId } = await import('../web/vault-web-logins.js')
    const id = webLoginExtraSecretId('shop-example-com')
    expect(id).toBe('web-login-shop-example-com.extra')
    expect(isWebLoginSecretId(id)).toBe(true)
    expect(isAgentReadableDecodedVaultId(id)).toBe(false)
    expect(isAgentAllowed(`/api/vault/${id}`, 'GET', 'geri', () => ({ [id]: ['geri'] }))).toBe(false)
    // An entry id never holds a dot, so web-login-<entry id> is never this id.
    expect(webLoginSecretId('shop-example-com-extra')).not.toBe(id)
    expect((await call('PUT', '/api/vault/web-logins/shop-example-com.extra', SESSION, {})).status).toBe(404)
  })
})

// VAULTSTARTURL1209: an optional start URL that may be on another origin (an OIDC app whose login form is reached only
// through its own redirect). It changes only where the filler starts; the origin the filler checks stays the entry's.
describe('the start URL (VAULTSTARTURL1209)', () => {
  it.each([
    ['http://app.example.net/', 'plain http off loopback'],
    ['javascript:alert(1)', 'a javascript: URL'],
    ['data:text/html,<form>', 'a data: URL'],
    ['file:///etc/passwd', 'a file: URL'],
    ['ftp://app.example.net/', 'an ftp: URL'],
    ['https://user:pw@app.example.net/', 'credentials in the URL'],
    ['not a url', 'not a URL'],
    [`https://app.example.net/${'a'.repeat(2100)}`, 'longer than 2048 characters'],
    [42, 'not a string'],
  ] as Array<[unknown, string]>)('create refuses %j (%s), and nothing goes to the vault', async (startUrl, _why) => {
    const r = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://idp.example.com', username: 'u', password: 'p', startUrl })
    expect(r.status).toBe(400)
    expect(r.json().error).toMatch(/startUrl/)
    expect(h.vault.size).toBe(0)
  })

  it('create accepts a start URL on another origin; the owner sees it, an agent does not', async () => {
    const e = await create({ origin: 'https://idp.example.com', startUrl: 'https://app.example.net', allowedAgents: ['geri'] })
    expect(e.startUrl).toBe('https://app.example.net/')
    expect(e.origin).toBe('https://idp.example.com')
    const agent = (await call('GET', '/api/vault/web-logins', ownToken('geri'))).json().logins as Array<Record<string, unknown>>
    expect(Object.keys(agent[0]!)).not.toContain('startUrl')
  })

  it('http on a loopback host is allowed (a local test page)', async () => {
    expect((await create({ startUrl: 'http://localhost:9341/start' })).startUrl).toBe('http://localhost:9341/start')
  })

  it('the filler starts at the start URL, and still gets the ENTRY origin to check against', async () => {
    const e = await create({ origin: 'https://idp.example.com', loginUrl: 'https://idp.example.com/login', startUrl: 'https://app.example.net/', allowedAgents: ['geri'] })
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'))).status).toBe(200)
    expect(fills[0]).toMatchObject({ origin: 'https://idp.example.com', loginUrl: 'https://app.example.net/' })
  })

  it('without a start URL the navigation is unchanged: the login page, else the origin root', async () => {
    const withLogin = await create({ loginUrl: 'https://shop.example.com/signin', allowedAgents: ['geri'] })
    await call('POST', `/api/vault/web-logins/${withLogin.id}/login`, ownToken('geri'))
    const bare = await create({ origin: 'https://other.example.com', allowedAgents: ['dani'] })
    await call('POST', `/api/vault/web-logins/${bare.id}/login`, ownToken('dani'))
    expect(fills.map((f) => f.loginUrl)).toEqual(['https://shop.example.com/signin', 'https://other.example.com/'])
  })

  it('update sets, refuses and clears it; a refused update writes nothing', async () => {
    const e = await create()
    const set = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { startUrl: 'https://app.example.net/start?x=1' })
    expect(set.json().login.startUrl).toBe('https://app.example.net/start?x=1')
    const bad = await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { startUrl: 'http://app.example.net/', password: 'new-pass' })
    expect(bad.status).toBe(400)
    expect(h.vault.get(`web-login-${e.id}`)).toBe(SECRET)
    const list = (await call('GET', '/api/vault/web-logins', SESSION)).json().logins as Array<Record<string, unknown>>
    expect(list[0]!.startUrl).toBe('https://app.example.net/start?x=1')
    expect((await call('PUT', `/api/vault/web-logins/${e.id}`, SESSION, { startUrl: '' })).json().login.startUrl).toBeNull()
  })

  it('only the owner may set it', async () => {
    const e = await create()
    for (const auth of [TOKEN, claims('geri'), ownToken('geri')]) {
      expect((await call('PUT', `/api/vault/web-logins/${e.id}`, auth, { startUrl: 'https://app.example.net/' })).status).toBe(403)
    }
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].startUrl).toBeNull()
  })
})

// VAULTKEEPOPEN1210: two owner switches. keepOpenOnSuccess tells the filler to leave the tab open after a success;
// allowAgentUrl lets the agent name, per call, a page on the entry's own origin (a per-message link), never stored.
describe('keepOpenOnSuccess and allowAgentUrl (VAULTKEEPOPEN1210)', () => {
  const LINK = 'https://shop.example.com/portal/decode?messageUuid=m-1&nonce=n0nce-77&recipientAddress=a%40b.hu'

  it('both are off by default, set on create and on update, returned to the owner, and refused when not a boolean', async () => {
    const plain = await create()
    expect(plain).toMatchObject({ keepOpenOnSuccess: false, allowAgentUrl: false })
    const on = await create({ origin: 'https://other.example.com', keepOpenOnSuccess: true, allowAgentUrl: true })
    expect(on).toMatchObject({ keepOpenOnSuccess: true, allowAgentUrl: true })
    const upd = await call('PUT', `/api/vault/web-logins/${plain.id}`, SESSION, { keepOpenOnSuccess: true })
    expect(upd.json().login).toMatchObject({ keepOpenOnSuccess: true, allowAgentUrl: false })
    // An update that omits them keeps them.
    expect((await call('PUT', `/api/vault/web-logins/${plain.id}`, SESSION, { username: 'x@example.com' })).json().login.keepOpenOnSuccess).toBe(true)
    expect((await call('PUT', `/api/vault/web-logins/${on.id}`, SESSION, { allowAgentUrl: false })).json().login.allowAgentUrl).toBe(false)
    for (const v of ['true', 1, null]) {
      expect((await call('PUT', `/api/vault/web-logins/${plain.id}`, SESSION, { keepOpenOnSuccess: v })).status).toBe(400)
      expect((await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://third.example.com', username: 'u', password: 'p', allowAgentUrl: v })).status).toBe(400)
    }
    const list = (await call('GET', '/api/vault/web-logins', SESSION)).json().logins as Array<Record<string, unknown>>
    expect(list.find((e) => e.id === plain.id)).toMatchObject({ keepOpenOnSuccess: true, allowAgentUrl: false })
    expect(list.find((e) => e.id === on.id)).toMatchObject({ keepOpenOnSuccess: true, allowAgentUrl: false })
  })

  it('only the owner may set them', async () => {
    const e = await create()
    for (const auth of [TOKEN, claims('geri'), ownToken('geri')]) {
      expect((await call('PUT', `/api/vault/web-logins/${e.id}`, auth, { keepOpenOnSuccess: true, allowAgentUrl: true })).status).toBe(403)
    }
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0]).toMatchObject({ keepOpenOnSuccess: false, allowAgentUrl: false })
  })

  it('the filler gets keepOpenOnSuccess from the entry', async () => {
    const off = await create({ allowedAgents: ['geri'] })
    await call('POST', `/api/vault/web-logins/${off.id}/login`, ownToken('geri'))
    const on = await create({ origin: 'https://other.example.com', allowedAgents: ['dani'], keepOpenOnSuccess: true })
    await call('POST', `/api/vault/web-logins/${on.id}/login`, ownToken('dani'))
    expect(fills.map((f) => f.keepOpenOnSuccess)).toEqual([false, true])
  })

  it('a per-call url on the entry\'s origin is opened for that call only, never stored, and its query is not logged', async () => {
    const e = await create({ allowedAgents: ['geri'], allowAgentUrl: true, loginUrl: 'https://shop.example.com/signin' })
    const r = await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'), { url: LINK })
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ outcome: 'success' })
    expect(fills).toHaveLength(1)
    expect(fills[0]).toMatchObject({ origin: 'https://shop.example.com', loginUrl: LINK })
    // The next call without a url opens the stored page again: the per-call url was not kept.
    await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'), {})
    expect(fills[1]!.loginUrl).toBe('https://shop.example.com/signin')
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].loginUrl).toBe('https://shop.example.com/signin')
    const logs = h.logs.join('\n')
    expect(logs).not.toContain('n0nce-77')
    expect(logs).not.toContain('messageUuid')
    expect(h.logs.filter((l) => l.includes('"event":"vault-web-login"') && l.includes('"urlOverride":true'))).toHaveLength(1)
  })

  it('a url on another origin (or with credentials, or not a URL) is 400, and no attempt is opened or recorded', async () => {
    const e = await create({ allowedAgents: ['geri'], allowAgentUrl: true })
    for (const url of ['https://evil.example.net/portal?x=1', 'http://shop.example.com/x', 'https://u:p@shop.example.com/x', 'not a url', 42]) {
      const r = await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'), { url })
      expect(r.status, String(url)).toBe(400)
      expect(r.json().error).toMatch(/origin/)
    }
    expect(fills).toHaveLength(0)
    const row = (await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0]
    expect(row).toMatchObject({ lastResult: null, lastAgent: null, locked: false })
    expect(h.logs.join('\n')).not.toContain('evil.example.net')
  })

  it('without the owner\'s allowAgentUrl a url is refused (403), and no attempt is opened or recorded', async () => {
    const e = await create({ allowedAgents: ['geri'], keepOpenOnSuccess: true })
    const r = await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'), { url: LINK })
    expect(r.status).toBe(403)
    expect(r.json().error).toMatch(/allowAgentUrl/)
    expect(fills).toHaveLength(0)
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0]).toMatchObject({ lastResult: null, lastAgent: null })
  })

  it('a body that is not a JSON object is 400, nothing opened', async () => {
    const e = await create({ allowedAgents: ['geri'] })
    expect((await call('POST', `/api/vault/web-logins/${e.id}/login`, ownToken('geri'), '{not json')).status).toBe(400)
    expect(fills).toHaveLength(0)
  })
})
