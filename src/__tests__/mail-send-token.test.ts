// GMAILSENDDRAFT1201, review 6154447019 (required 2 (a)): the Gmail draft sender's credential (mail-send-* vault ids)
// is never served, resolved or bound by a generic vault path, an agent's own token cannot read it, and the dashboard
// exchanges it in-process: POST /api/mail/gmail-send-draft/token hands out only a short-lived access token.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const STORE = mkdtempSync(join(tmpdir(), 'mail-send-token-'))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), STORE_DIR: STORE }))
const logSpy = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
vi.mock('../logger.js', () => ({ logger: logSpy, PRETTY_OPTIONS: {} }))

const CLIENT = 'mail-send-gmail-client'
const REFRESH = 'mail-send-gmail-refresh'
const CLIENT_SECRET = 'client-secret-9c1d'
const REFRESH_TOKEN = 'refresh-token-4e7b'
const vaultValues: Record<string, string> = {}
const reads: string[] = []
vi.mock('../web/vault.js', () => ({
  listSecrets: () => Object.keys(vaultValues).map((id) => ({ id, label: 'x', createdAt: '', updatedAt: '' })),
  setSecret: () => {},
  deleteSecret: () => true,
  updateSecretLabel: () => true,
  getSecret: (id: string) => { reads.push(id); return vaultValues[id] ?? null },
  getSecretsForEnv: () => ({}),
  normalizeVaultLabel: (_i: string, l: string) => l,
  VAULT_LABEL_MAX_LENGTH: 200,
}))
let tokenCall: { url: string; form: string } | null = null
let tokenAnswer: { status: number; body: unknown } | 'throw' = { status: 200, body: { access_token: 'ya29.short-lived', expires_in: 3599 } }
vi.mock('../web/mail-send-token.js', async (orig) => {
  const o = await orig<typeof import('../web/mail-send-token.js')>()
  return {
    ...o,
    postTokenForm: async (url: string, form: string) => {
      tokenCall = { url, form }
      if (tokenAnswer === 'throw') throw new Error('network down')
      return tokenAnswer
    },
  }
})

const { tryHandleConnectors } = await import('../web/routes/connectors.js')
const { isMailSendSecretId, isAgentReadableDecodedVaultId } = await import('../web/vault-acl.js')

type Auth = RouteContext['auth']
const OWNER: Auth = { kind: 'session', user: 'owner' }
const SHARED: Auth = { kind: 'token' } as Auth
const AGENT_OWN: Auth = { kind: 'token', tokenAgent: 'geri' } as Auth

async function call(method: string, path: string, auth: Auth, body?: unknown) {
  const res = {
    statusCode: 200, body: '', headers: {} as Record<string, string>,
    writeHead(c: number) { res.statusCode = c },
    end(b?: string) { res.body = b ?? '' },
    setHeader(k: string, v: string) { res.headers[k] = v },
    getHeader(k: string) { return res.headers[k] },
  }
  const req = (body !== undefined ? Readable.from([Buffer.from(JSON.stringify(body))]) : Readable.from([])) as unknown as http.IncomingMessage
  Object.assign(req, { headers: {}, method, url: path })
  await tryHandleConnectors({ req, res: res as unknown as http.ServerResponse, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as RouteContext)
  return res
}

beforeEach(() => {
  for (const k of Object.keys(vaultValues)) delete vaultValues[k]
  vaultValues[CLIENT] = JSON.stringify({ installed: { client_id: 'cid-1', client_secret: CLIENT_SECRET } })
  vaultValues[REFRESH] = REFRESH_TOKEN
  vaultValues.PLAIN = 'plain'
  reads.length = 0; tokenCall = null; logSpy.info.mockClear(); logSpy.warn.mockClear()
  tokenAnswer = { status: 200, body: { access_token: 'ya29.short-lived', expires_in: 3599 } }
})

describe('the mail-send-* ids', () => {
  it('the prefix rule, also for an agent\'s own read floor', () => {
    expect(isMailSendSecretId(CLIENT)).toBe(true)
    expect(isMailSendSecretId(' Mail-Send-X ')).toBe(true)
    expect(isMailSendSecretId('mailsend-x')).toBe(false)
    expect(isAgentReadableDecodedVaultId(REFRESH)).toBe(false)
    expect(isAgentReadableDecodedVaultId('PLAIN')).toBe(true)
  })
  it.each([['the owner', OWNER], ['the shared token', SHARED], ['an agent\'s own token', AGENT_OWN]])('the value route refuses it for %s, nothing decrypted', async (_l, auth) => {
    for (const id of [CLIENT, REFRESH]) {
      const r = await call('GET', `/api/vault/${id}`, auth)
      expect(r.statusCode).toBe(403)
      expect(r.body).not.toContain(REFRESH_TOKEN)
      expect(r.body).not.toContain(CLIENT_SECRET)
    }
    expect(reads).not.toContain(CLIENT)
    expect(reads).not.toContain(REFRESH)
  })
  it('resolve refuses it with reason mail-send, nothing decrypted', async () => {
    const r = await call('POST', '/api/vault/resolve', OWNER, { ids: [REFRESH, 'PLAIN'] })
    const out = JSON.parse(r.body) as { values: Record<string, string>; refused: Array<{ id: string; reason: string }> }
    expect(out.refused).toEqual([{ id: REFRESH, reason: 'mail-send' }])
    expect(out.values).toEqual({ PLAIN: 'plain' })
    expect(reads).not.toContain(REFRESH)
  })
  it('a binding to an env var or a header is refused', async () => {
    const r = await call('POST', '/api/vault/bindings', OWNER, { vaultSecretId: REFRESH, envVar: 'X', target: 'global' })
    expect(r.statusCode).toBe(400)
    expect(r.body).toContain('Mail sending credentials cannot be bound')
  })
  it('the two .mjs resolvers refuse it (same one-line rule as web-login-)', () => {
    const resolve = readFileSync(join(process.cwd(), 'scripts', 'vault-resolve.mjs'), 'utf-8')
    const headers = readFileSync(join(process.cwd(), 'scripts', 'vault-headers-helper.mjs'), 'utf-8')
    expect(resolve).toMatch(/secretId\.toLowerCase\(\)\.startsWith\('mail-send-'\)\) \{\s*process\.stderr\.write\(`vault-resolve: refused, mail sending credentials/)
    expect(headers).toMatch(/vaultId\.toLowerCase\(\)\.startsWith\('mail-send-'\)\) \{\s*process\.stderr\.write\(`vault-headers-helper: refused, mail sending credentials/)
  })
})

describe('POST /api/mail/gmail-send-draft/token', () => {
  it.each([['the shared token (the main agent)', SHARED], ['an owner session', OWNER]])('%s gets a short-lived access token; the secrets never leave', async (_l, auth) => {
    const r = await call('POST', '/api/mail/gmail-send-draft/token', auth, {})
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body)).toEqual({ access_token: 'ya29.short-lived', expires_in: 3599 })
    expect(r.headers['Cache-Control']).toBe('no-store')
    expect(r.body).not.toContain(REFRESH_TOKEN)
    expect(r.body).not.toContain(CLIENT_SECRET)
    expect(tokenCall?.url).toBe('https://oauth2.googleapis.com/token')
    expect(new URLSearchParams(tokenCall!.form).get('refresh_token')).toBe(REFRESH_TOKEN)
    const logged = JSON.stringify([...logSpy.info.mock.calls, ...logSpy.warn.mock.calls])
    expect(logged).toContain('mail-send-token-issued')
    expect(logged).not.toContain('ya29.short-lived')
    expect(logged).not.toContain(REFRESH_TOKEN)
  })
  it('a sub-agent\'s OWN token is refused (403), the vault is not even read', async () => {
    const r = await call('POST', '/api/mail/gmail-send-draft/token', AGENT_OWN, {})
    expect(r.statusCode).toBe(403)
    expect(reads).toEqual([])
    expect(tokenCall).toBeNull()
  })
  it.each([['approver', { kind: 'approver' }], ['colleague', { kind: 'colleague' }], ['device', { kind: 'device', scope: 'full' }], ['none', null]])('a %s caller is refused', async (_l, auth) => {
    const r = await call('POST', '/api/mail/gmail-send-draft/token', auth as Auth, {})
    expect(r.statusCode).toBe(403)
    expect(tokenCall).toBeNull()
  })
  it('not configured: 409 not-configured, no call to Google', async () => {
    delete vaultValues[REFRESH]
    const r = await call('POST', '/api/mail/gmail-send-draft/token', SHARED, {})
    expect(r.statusCode).toBe(409)
    expect(JSON.parse(r.body).code).toBe('not-configured')
    expect(tokenCall).toBeNull()
  })
  it('a client entry that is not an OAuth client JSON: 409 bad-client', async () => {
    vaultValues[CLIENT] = 'not json'
    const r = await call('POST', '/api/mail/gmail-send-draft/token', SHARED, {})
    expect(r.statusCode).toBe(409)
    expect(JSON.parse(r.body).code).toBe('bad-client')
  })
  it('the plain client JSON form works too', async () => {
    vaultValues[CLIENT] = JSON.stringify({ client_id: 'cid-2', client_secret: CLIENT_SECRET })
    const r = await call('POST', '/api/mail/gmail-send-draft/token', SHARED, {})
    expect(r.statusCode).toBe(200)
    expect(new URLSearchParams(tokenCall!.form).get('client_id')).toBe('cid-2')
  })
  it('Google refuses, or gives no answer: 502, no token, no secret in the answer or the log', async () => {
    tokenAnswer = { status: 400, body: { error: 'invalid_grant' } }
    let r = await call('POST', '/api/mail/gmail-send-draft/token', SHARED, {})
    expect(r.statusCode).toBe(502)
    expect(JSON.parse(r.body).code).toBe('exchange-failed')
    tokenAnswer = 'throw'
    r = await call('POST', '/api/mail/gmail-send-draft/token', SHARED, {})
    expect(r.statusCode).toBe(502)
    expect(JSON.parse(r.body).code).toBe('no-answer')
    const logged = JSON.stringify(logSpy.warn.mock.calls)
    expect(logged).not.toContain(REFRESH_TOKEN)
    expect(logged).not.toContain(CLIENT_SECRET)
  })
})
