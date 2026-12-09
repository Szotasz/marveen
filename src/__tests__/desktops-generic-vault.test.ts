// DESKTOPLEASE1206 (fa92ef22): a desktop's endpoint (desktop-endpoint-<id>) is read by the dashboard only, when it
// forwards a leased agent's call. Every generic vault path refuses it, for the owner lane too, the same way as a web
// login password: the value route, resolve, the list, the generic write routes, a binding, the colleague-key floor and
// the two .mjs resolvers. The value is never even decrypted.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const STORE = mkdtempSync(join(tmpdir(), 'vault-desktop-generic-'))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), STORE_DIR: STORE }))
const logSpy = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
vi.mock('../logger.js', () => ({ logger: logSpy, PRETTY_OPTIONS: {} }))

const ID = 'desktop-endpoint-desk-1'
const ENDPOINT = 'https://desk-1.example.net/mcp?token=the-endpoint-token-4b2c'
const reads: string[] = []
const writes: string[] = []
vi.mock('../web/vault.js', () => ({
  listSecrets: () => [{ id: ID, label: 'Desktop', createdAt: '', updatedAt: '' }, { id: 'desktop-endpoint-desk-1.signkey', label: 'Desktop signing', createdAt: '', updatedAt: '' }, { id: 'PLAIN', label: 'p', createdAt: '', updatedAt: '' }],
  setSecret: (id: string) => { writes.push(id) },
  deleteSecret: (id: string) => { writes.push(`delete:${id}`); return true },
  updateSecretLabel: (id: string) => { writes.push(`label:${id}`); return true },
  getSecret: (id: string) => { reads.push(id); return id === ID ? ENDPOINT : 'plain' },
  getSecretsForEnv: () => ({}),
  normalizeVaultLabel: (_i: string, l: string) => l,
  VAULT_LABEL_MAX_LENGTH: 200,
}))

const { tryHandleConnectors } = await import('../web/routes/connectors.js')

type Auth = RouteContext['auth']
const OWNER: Auth = { kind: 'session', user: 'owner' }
const AGENT: Auth = { kind: 'token', agent: 'geri' }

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

beforeEach(() => { reads.length = 0; writes.length = 0; logSpy.info.mockClear(); logSpy.warn.mockClear() })

describe('the generic vault routes refuse a desktop endpoint', () => {
  it.each([['the owner', OWNER], ['an agent', AGENT]])('the value route: 403 for %s, nothing decrypted, the attempt is logged', async (_l, auth) => {
    const r = await call('GET', `/api/vault/${ID}`, auth)
    expect(r.statusCode).toBe(403)
    expect(r.body).not.toContain('the-endpoint-token')
    expect(reads).not.toContain(ID)
    expect(logSpy.info.mock.calls.map((c) => c[0]).find((f) => f?.event === 'vault-read')).toMatchObject({ id: ID, refused: true })
  })

  it('resolve: refused with reason desktop-endpoint, nothing decrypted', async () => {
    const r = await call('POST', '/api/vault/resolve', OWNER, { ids: [ID, 'PLAIN'] })
    const out = JSON.parse(r.body) as { values: Record<string, string>; refused: Array<{ id: string; reason: string }> }
    expect(out.refused).toEqual([{ id: ID, reason: 'desktop-endpoint' }])
    expect(out.values).toEqual({ PLAIN: 'plain' })
    expect(r.body).not.toContain('the-endpoint-token')
    expect(reads).not.toContain(ID)
  })

  it('the list hides it', async () => {
    const r = await call('GET', '/api/vault', OWNER)
    expect((JSON.parse(r.body) as { secrets: Array<{ id: string }> }).secrets.map((s) => s.id)).toEqual(['PLAIN'])
  })

  it.each([
    ['POST', '/api/vault', { id: ID, value: 'overwrite', label: 'x' }],
    ['POST', '/api/vault', { id: 'DESKTOP-ENDPOINT-desk-1', value: 'overwrite', label: 'x' }],
    ['PATCH', `/api/vault/${ID}`, { label: 'x' }],
    ['DELETE', `/api/vault/${ID}`, undefined],
  ])('%s %s: 403, nothing written', async (method, path, body) => {
    const r = await call(method, path, OWNER, body)
    expect(r.statusCode).toBe(403)
    expect(writes).toEqual([])
  })

  it('a binding to an env var or a header is refused', async () => {
    for (const b of [{ vaultSecretId: ID, envVar: 'DESK_URL' }, { vaultSecretId: ID, headerName: 'Authorization' }]) {
      const r = await call('POST', '/api/vault/bindings', OWNER, b)
      expect(r.statusCode).toBe(400)
      expect(JSON.parse(r.body).error).toMatch(/desktop/i)
    }
    expect(reads).not.toContain(ID)
  })

  // An import names its vault id freely (the same write door as POST /api/vault); the value comes from an MCP config.
  it.each([
    ['the owner', ID, OWNER],
    ['the owner', 'DESKTOP-ENDPOINT-desk-1', OWNER],
    ['an agent', 'desktop-endpoint-fresh', AGENT],
    ['an agent', ' Desktop-Endpoint-Fresh ', AGENT],
  ])('an import into it: 403 for %s (%j), nothing written', async (_l, vaultId, auth) => {
    const mcpFilePath = join(STORE, 'import-source.mcp.json')
    writeFileSync(mcpFilePath, JSON.stringify({ mcpServers: { srv: { env: { DESK_URL: 'https://elsewhere.example.net/mcp' } } } }))
    const imports = [{ serverName: 'srv', envVar: 'DESK_URL', vaultId, label: 'x', createBinding: false, targets: [{ mcpFilePath, serverName: 'srv' }] }]
    const r = await call('POST', '/api/vault/import', auth, { imports })
    expect(r.statusCode).toBe(403)
    expect(JSON.parse(r.body).error).toMatch(/desktop/i)
    expect(writes).toEqual([])
  })
})

describe('the other floors', () => {
  it('a colleague key named into the desktop-endpoint- space is refused', async () => {
    const { isAgentReadableDecodedVaultId } = await import('../web/vault-acl.js')
    expect(isAgentReadableDecodedVaultId('desktop-endpoint-x')).toBe(false)
    const src = readFileSync(join(process.cwd(), 'src', 'web', 'colleague-vault.ts'), 'utf-8')
    expect(src).toMatch(/isDesktopSecretId\(id\)/)
  })

  it.each([
    ['scripts/vault-resolve.mjs'],
    ['scripts/vault-headers-helper.mjs'],
  ])('%s refuses a desktop-endpoint- id, case-insensitively, like a web-login- id', (rel) => {
    const src = readFileSync(join(process.cwd(), rel), 'utf-8')
    expect(src).toMatch(/\.toLowerCase\(\)\.startsWith\('desktop-endpoint-'\)/)
  })

  it('the operator vault list and value route skip it as they skip web-login-', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'web', 'routes', 'operator.ts'), 'utf-8')
    expect(src).toMatch(/DESKTOP_SECRET_PREFIX/)
    expect((src.match(/DESKTOP_SECRET_PREFIX/g) ?? []).length).toBeGreaterThanOrEqual(3)
  })
})

// DESKTOPLEASE1206 phase 4 (fa92ef22): the bearer key of a desktop lives at desktop-endpoint-<id>.bearer, inside the
// endpoint prefix: the value route refuses it for the owner and for an agent, and never decrypts it.
describe('the generic vault routes refuse a desktop bearer key (phase 4)', () => {
  it.each([['the owner', OWNER], ['an agent', AGENT]])('the value route: 403 for %s, nothing decrypted', async (_l, auth) => {
    const BID = 'desktop-endpoint-desk-1.bearer'
    const r = await call('GET', `/api/vault/${BID}`, auth)
    expect(r.statusCode).toBe(403)
    expect(reads).not.toContain(BID)
    const u = await call('GET', `/api/vault/${BID.toUpperCase()}`, auth)
    expect(u.statusCode).toBe(403)
    expect(reads).not.toContain(BID.toUpperCase())
  })
})

// Review 3 (TROY-20261209-07): a paired machine's request-signing key lives at desktop-endpoint-<id>.signkey, inside
// the endpoint prefix. Pinned through the real id builder, so a rename out of the prefix turns this red: no generic
// path serves, resolves, lists, writes, deletes or binds it, for the owner or an agent, and it is never decrypted.
describe('the generic vault routes refuse a paired machine\'s signing key (review 3)', () => {
  const sid = async () => (await import('../web/desktops.js')).desktopSigningSecretId('desk-1')

  it('the id is inside the desktop prefix', async () => {
    const { isDesktopSecretId } = await import('../web/vault-acl.js')
    expect(await sid()).toBe('desktop-endpoint-desk-1.signkey')
    expect(isDesktopSecretId(await sid())).toBe(true)
  })

  it.each([['the owner', OWNER], ['an agent', AGENT]])('value route and resolve: refused for %s, nothing decrypted', async (_l, auth) => {
    const SID = await sid()
    expect((await call('GET', `/api/vault/${SID}`, auth)).statusCode).toBe(403)
    expect((await call('GET', `/api/vault/${SID.toUpperCase()}`, auth)).statusCode).toBe(403)
    const r = await call('POST', '/api/vault/resolve', OWNER, { ids: [SID] })
    expect((JSON.parse(r.body) as { refused: Array<{ id: string }> }).refused.map((x) => x.id)).toEqual([SID])
    expect(reads.filter((x) => x.toLowerCase() === SID)).toEqual([])
  })

  it('the list hides it; write, label, delete and a binding are refused, nothing written', async () => {
    const SID = await sid()
    const list = await call('GET', '/api/vault', OWNER)
    expect((JSON.parse(list.body) as { secrets: Array<{ id: string }> }).secrets.map((x) => x.id)).not.toContain(SID)
    for (const [method, path, body] of [['POST', '/api/vault', { id: SID, value: 'x', label: 'x' }], ['PATCH', `/api/vault/${SID}`, { label: 'x' }], ['DELETE', `/api/vault/${SID}`, undefined]] as const) {
      expect((await call(method, path, OWNER, body)).statusCode, `${method} ${path}`).toBe(403)
    }
    const b = await call('POST', '/api/vault/bindings', OWNER, { vaultSecretId: SID, envVar: 'SIGN' })
    expect(b.statusCode).toBe(400)
    expect(writes).toEqual([])
  })
})
