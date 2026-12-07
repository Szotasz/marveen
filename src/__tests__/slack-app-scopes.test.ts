// SLACKVAULTREAD1204 (A1): POST /api/slack/app-scopes extends a fleet Slack app's bot scopes in the dashboard process.
// Pinned here (Samu 38520): the config token pair never appears in a response or a log line; the owner's
// permission_change approval, bound to the agent and the scopes, is consumed BEFORE the first Slack call and stays
// used after a Slack failure; one operation at a time; a rotated pair goes through a 0600 rescue file that is removed
// only after the vault write reads back, and a left-over rescue file is stored first by the next call.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

const STORE = mkdtempSync(join(tmpdir(), 'slack-app-scopes-'))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), STORE_DIR: STORE }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, PRETTY_OPTIONS: {} }))

// Token-shaped stand-ins, assembled from pieces so the source itself carries no token shape for the secret scan.
const X = ['x', 'o', 'x'].join('')
const ACCESS = `${X}e.${X}p-SENTINEL-ACCESS-1`
const REFRESH = `${X}e-SENTINEL-REFRESH-1`
const BOT = `${X}b-SENTINEL-BOT`
const NEW_ACCESS = `${X}e.${X}p-SENTINEL-ACCESS-2`
const NEW_REFRESH = `${X}e-SENTINEL-REFRESH-2`
const SENTINELS = [ACCESS, REFRESH, BOT, NEW_ACCESS, NEW_REFRESH, 'SENTINEL']

const vault = new Map<string, string>()
let failSetSecret = false
const setSecretSeen: Array<{ id: string; rescueExists: boolean; rescueMode: number | null }> = []
vi.mock('../web/vault.js', () => ({
  getSecret: (id: string) => vault.get(id) ?? null,
  setSecret: (id: string, _label: string, value: string) => {
    const p = join(STORE, '.slack-config-rescue.json')
    setSecretSeen.push({ id, rescueExists: existsSync(p), rescueMode: existsSync(p) ? statSync(p).mode & 0o777 : null })
    if (failSetSecret) throw new Error('vault write failed')
    vault.set(id, value)
  },
}))

interface Row { id: string; category: string; hash: string; consumed: boolean }
const approvals = new Map<string, Row>()
const consumeCalls: Array<Record<string, unknown>> = []
vi.mock('../db.js', () => ({
  CATEGORY_CONSUME_DEFAULT_WINDOW_S: 1800,
  consumeCategoryApproval: (p: { id: string; category: string; contentHash: string | null }) => {
    consumeCalls.push(p)
    const row = approvals.get(p.id)
    if (!row) return { ok: false, reason: 'not_found', approval: null }
    if (row.category !== p.category) return { ok: false, reason: 'wrong_category', approval: row }
    if (row.consumed) return { ok: false, reason: 'already_consumed', approval: row }
    if (row.hash !== p.contentHash) return { ok: false, reason: 'hash_mismatch', approval: row }
    row.consumed = true
    return { ok: true, approval: row }
  },
}))

const mod = await import('../web/slack-app-scopes.js')
const { tryHandleSlackAppScopes } = await import('../web/routes/slack-app-scopes.js')
const { logger } = await import('../logger.js')
const RESCUE = join(STORE, '.slack-config-rescue.json')

afterAll(() => { mod._setSlackCallForTest(null); rmSync(STORE, { recursive: true, force: true }) })

type Reply = Record<string, unknown>
let calls: Array<{ method: string; token: string; params: Record<string, string> }> = []
let scopesOnApp: string[] = []
let handlers: Partial<Record<string, (token: string, params: Record<string, string>) => Reply | Promise<Reply>>> = {}

function slack(method: string, token: string, params: Record<string, string>): Promise<Reply> {
  calls.push({ method, token, params })
  const h = handlers[method]
  if (h) return Promise.resolve(h(token, params))
  switch (method) {
    case 'auth.test': return Promise.resolve({ ok: true, bot_id: 'B1' })
    case 'bots.info': return Promise.resolve({ ok: true, bot: { app_id: 'A1' } })
    case 'apps.manifest.export':
      return Promise.resolve(token === vault.get('SLACK_ACCESS_TOKEN')
        ? { ok: true, manifest: { display_information: { name: 'x' }, oauth_config: { scopes: { bot: [...scopesOnApp] } } } }
        : { ok: false, error: 'invalid_auth' })
    case 'apps.manifest.update':
      scopesOnApp = JSON.parse(params.manifest).oauth_config.scopes.bot
      return Promise.resolve({ ok: true, permissions_updated: true })
    case 'tooling.tokens.rotate':
      return Promise.resolve(params.refresh_token === vault.get('SLACK_REFRESH_TOKEN')
        ? { ok: true, token: NEW_ACCESS, refresh_token: NEW_REFRESH }
        : { ok: false, error: 'invalid_refresh_token' })
  }
  return Promise.resolve({ ok: false, error: 'unknown_method' })
}

function approve(id: string, agent: string, scopes: string[], category = 'permission_change'): void {
  approvals.set(id, { id, category, hash: mod.scopeAddHash(agent, [...new Set(scopes)].sort()), consumed: false })
}

function mkRes() {
  const r = {
    statusCode: 200, body: '', headers: {} as Record<string, string>,
    writeHead(c: number, hd?: Record<string, string>) { r.statusCode = c; Object.assign(r.headers, hd ?? {}) },
    end(b?: string) { r.body = b ?? '' },
    setHeader(k: string, v: string) { r.headers[k] = v },
    getHeader(k: string) { return r.headers[k] },
  }
  return r
}

async function call(body: unknown, kind: string = 'token') {
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(req as any).headers = { 'content-type': 'application/json' }
  ;(req as any).method = 'POST'
  const res = mkRes()
  const ctx = { req, res, path: '/api/slack/app-scopes', method: 'POST', url: new URL('http://x/api/slack/app-scopes'), auth: { kind } } as unknown as RouteContext
  const handled = await tryHandleSlackAppScopes(ctx)
  return { handled, status: res.statusCode, text: res.body, json: JSON.parse(res.body || '{}') as Record<string, any> }
}

function logged(): string {
  const l = logger as unknown as Record<string, { mock: { calls: unknown[][] } }>
  return JSON.stringify(['info', 'warn', 'error', 'debug'].flatMap((k) => l[k].mock.calls))
}

function expectNoSecret(...texts: string[]): void {
  for (const t of [...texts, logged()]) for (const s of SENTINELS) expect(t).not.toContain(s)
}

beforeEach(() => {
  vault.clear()
  vault.set('SLACK_ACCESS_TOKEN', ACCESS)
  vault.set('SLACK_REFRESH_TOKEN', REFRESH)
  vault.set('lucy_Slack_xoxb', BOT)
  approvals.clear()
  consumeCalls.length = 0
  setSecretSeen.length = 0
  failSetSecret = false
  calls = []
  handlers = {}
  scopesOnApp = ['chat:write', 'im:history']
  rmSync(RESCUE, { force: true })
  for (const k of ['info', 'warn', 'error', 'debug']) (logger as any)[k].mockClear()
  mod._setSlackCallForTest(slack as any)
  mod.release()
})

describe('POST /api/slack/app-scopes', () => {
  it('adds the missing scopes with an approval bound to the agent and the scopes, and no token leaves the process', async () => {
    approve('ap-1', 'lucy', ['pins:write', 'chat:write', 'bookmarks:write'])
    const r = await call({ agent: 'lucy', scopes: ['pins:write', 'chat:write', 'bookmarks:write', 'pins:write'], approval_id: 'ap-1' })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true, app_id: 'A1', before: ['chat:write', 'im:history'], added: ['bookmarks:write', 'pins:write'], rotated: false, permissions_updated: true })
    expect(r.json.after).toEqual(['chat:write', 'im:history', 'bookmarks:write', 'pins:write'])
    expect(consumeCalls).toEqual([expect.objectContaining({ id: 'ap-1', category: 'permission_change', consumer: 'slack-app-scopes',
      contentHash: mod.scopeAddHash('lucy', ['bookmarks:write', 'chat:write', 'pins:write']) })])
    expect(calls.map((c) => c.method)).toEqual(['auth.test', 'bots.info', 'apps.manifest.export', 'apps.manifest.update', 'apps.manifest.export'])
    expectNoSecret(r.text)
  })

  it('consumes the approval BEFORE the first Slack call', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    handlers['auth.test'] = () => { expect(approvals.get('ap-1')!.consumed).toBe(true); return { ok: true, bot_id: 'B1' } }
    expect((await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })).status).toBe(200)
  })

  it('sends nothing to Slack without a usable approval for exactly this agent and these scopes', async () => {
    approve('other-scopes', 'lucy', ['pins:write'])
    approve('other-agent', 'zara', ['groups:write'])
    approve('other-cat', 'lucy', ['groups:write'], 'deploy_retry')
    approve('used', 'lucy', ['groups:write']); approvals.get('used')!.consumed = true
    const cases: Array<[string, number, string]> = [
      ['missing', 404, 'not_found'], ['other-scopes', 409, 'hash_mismatch'], ['other-agent', 409, 'hash_mismatch'],
      ['other-cat', 409, 'wrong_category'], ['used', 409, 'already_consumed'],
    ]
    for (const [id, status, reason] of cases) {
      const r = await call({ agent: 'lucy', scopes: ['groups:write'], approval_id: id })
      expect([id, r.status, r.json.reason]).toEqual([id, status, reason])
    }
    expect(calls).toEqual([])
  })

  it('keeps the approval used when Slack fails afterwards, says so, and a retry with the same approval is refused', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    handlers['apps.manifest.update'] = () => ({ ok: false, error: 'invalid_manifest' })
    const r = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, reason: 'slack_failed', stage: 'apps.manifest.update', slack_error: 'invalid_manifest' })
    expect(r.json.error).toContain('new approval')
    expect(approvals.get('ap-1')!.consumed).toBe(true)
    calls = []
    const again = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect([again.status, again.json.reason]).toEqual([409, 'already_consumed'])
    expect(calls).toEqual([])
  })

  it('passes only a Slack error code through, never other text from the answer', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    handlers['auth.test'] = () => ({ ok: false, error: `bad ${BOT}` })
    const r = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect([r.status, r.json.stage, r.json.slack_error]).toEqual([502, 'auth.test', 'unexpected'])
    expectNoSecret(r.text)
  })

  it('does not call the update when every scope is already on the app', async () => {
    approve('ap-1', 'lucy', ['chat:write'])
    const r = await call({ agent: 'lucy', scopes: ['chat:write'], approval_id: 'ap-1' })
    expect(r.json).toMatchObject({ ok: true, added: [], before: ['chat:write', 'im:history'], after: ['chat:write', 'im:history'] })
    expect(calls.map((c) => c.method)).not.toContain('apps.manifest.update')
  })

  it('rotates an expired pair inside the operation through a 0600 rescue file, removed after the vault reads back', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    let first = true
    handlers['apps.manifest.export'] = (token) => {
      if (first) { first = false; return { ok: false, error: 'token_expired' } }
      return token === NEW_ACCESS ? { ok: true, manifest: { oauth_config: { scopes: { bot: [...scopesOnApp] } } } } : { ok: false, error: 'invalid_auth' }
    }
    const r = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect(r.status).toBe(200)
    expect(r.json.rotated).toBe(true)
    expect([vault.get('SLACK_ACCESS_TOKEN'), vault.get('SLACK_REFRESH_TOKEN')]).toEqual([NEW_ACCESS, NEW_REFRESH])
    expect(setSecretSeen).toEqual([
      { id: 'SLACK_ACCESS_TOKEN', rescueExists: true, rescueMode: 0o600 },
      { id: 'SLACK_REFRESH_TOKEN', rescueExists: true, rescueMode: 0o600 },
    ])
    expect(existsSync(RESCUE)).toBe(false)
    expect(calls.filter((c) => c.method === 'tooling.tokens.rotate')).toHaveLength(1)
    expectNoSecret(r.text)
  })

  it('keeps the rescue file when the vault write fails, and the next call stores it first', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    handlers['apps.manifest.export'] = () => ({ ok: false, error: 'token_expired' })
    failSetSecret = true
    const r = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect(r.json).toMatchObject({ ok: false, stage: 'rotate_store', slack_error: 'rescue_file_kept' })
    expect(existsSync(RESCUE)).toBe(true)
    expect(statSync(RESCUE).mode & 0o777).toBe(0o600)
    expectNoSecret(r.text)

    failSetSecret = false
    delete handlers['apps.manifest.export']
    approve('ap-2', 'lucy', ['pins:write'])
    calls = []
    const next = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-2' })
    expect(next.status).toBe(200)
    expect([vault.get('SLACK_ACCESS_TOKEN'), vault.get('SLACK_REFRESH_TOKEN')]).toEqual([NEW_ACCESS, NEW_REFRESH])
    expect(existsSync(RESCUE)).toBe(false)
    expect(calls.map((c) => c.method)).not.toContain('tooling.tokens.rotate')
  })

  it('does nothing, and leaves the approval untouched, while a rescue file cannot be stored', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    writeFileSync(RESCUE, 'not json', { mode: 0o600 })
    const r = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect([r.status, r.json.reason]).toEqual([500, 'rescue_pending'])
    expect(consumeCalls).toEqual([])
    expect(calls).toEqual([])
    expect(existsSync(RESCUE)).toBe(true)
  })

  it('keeps a valid rescue file while its vault write fails, and spends nothing', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    writeFileSync(RESCUE, JSON.stringify({ SLACK_ACCESS_TOKEN: NEW_ACCESS, SLACK_REFRESH_TOKEN: NEW_REFRESH }), { mode: 0o600 })
    failSetSecret = true
    const r = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect([r.status, r.json.reason]).toEqual([500, 'rescue_pending'])
    expect(existsSync(RESCUE)).toBe(true)
    expect(consumeCalls).toEqual([])
    expectNoSecret(r.text)
  })

  it('runs one operation at a time: a second call gets 409 busy and spends nothing, and the pair rotates once', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    approve('ap-2', 'lucy', ['pins:write'])
    let open: (v: Reply) => void = () => {}
    let first = true
    handlers['apps.manifest.export'] = (token) => {
      if (first) { first = false; return new Promise<Reply>((res) => { open = res }) }
      return token === vault.get('SLACK_ACCESS_TOKEN') ? { ok: true, manifest: { oauth_config: { scopes: { bot: [...scopesOnApp] } } } } : { ok: false, error: 'invalid_auth' }
    }
    const one = call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' })
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toContain('apps.manifest.export'))
    const two = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-2' })
    expect([two.status, two.json.reason]).toEqual([409, 'busy'])
    expect(approvals.get('ap-2')!.consumed).toBe(false)
    open({ ok: false, error: 'token_expired' })
    expect((await one).status).toBe(200)
    expect(calls.filter((c) => c.method === 'tooling.tokens.rotate')).toHaveLength(1)
    const three = await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-2' })
    expect(three.status).toBe(200)
  })

  it('refuses other credential kinds and malformed requests before anything else', async () => {
    approve('ap-1', 'lucy', ['pins:write'])
    for (const kind of ['device', 'federation', 'colleague', 'approver', 'setup']) {
      expect((await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' }, kind)).status).toBe(403)
    }
    const bad: unknown[] = [
      'not json', { agent: '../x', scopes: ['pins:write'], approval_id: 'ap-1' }, { agent: 'lucy', scopes: [], approval_id: 'ap-1' },
      { agent: 'lucy', scopes: ['Pins:Write'], approval_id: 'ap-1' }, { agent: 'lucy', scopes: Array.from({ length: 31 }, (_, i) => `s${i}`), approval_id: 'ap-1' },
      { agent: 'lucy', scopes: ['pins:write'] }, { agent: 'lucy', scopes: ['pins:write'], approval_id: 'a b' },
    ]
    for (const b of bad) expect((await call(b)).status).toBe(400)
    const none = await call({ agent: 'zara', scopes: ['pins:write'], approval_id: 'ap-1' })
    expect([none.status, none.json.reason]).toEqual([404, 'no_bot_token'])
    expect(consumeCalls).toEqual([])
    expect(calls).toEqual([])
    expect((await call({ agent: 'lucy', scopes: ['pins:write'], approval_id: 'ap-1' }, 'session')).status).toBe(200)
  })
})
