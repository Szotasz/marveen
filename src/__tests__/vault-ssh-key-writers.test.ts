// SSHKULCSIRO923: the two generic vault writers take no `ssh-key-` id, whoever asks. The SSH key pool writes its own keys
// (routes/vault-ssh.ts, routes/vault-ssh-keys.ts). A refused write leaves a log row, without the value.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const STORE = mkdtempSync(join(tmpdir(), 'vault-ssh-writers-'))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), STORE_DIR: STORE }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, PRETTY_OPTIONS: {} }))

const setSecret = vi.fn()
vi.mock('../web/vault.js', () => ({
  listSecrets: () => [{ id: 'ssh-key-stored', label: 'x', createdAt: '', updatedAt: '' }],
  setSecret: (...a: unknown[]) => (setSecret as any)(...a),
  deleteSecret: () => false,
  getSecret: () => null,
  getSecretsForEnv: () => ({}),
  updateSecretLabel: () => false,
  VAULT_LABEL_MAX_LENGTH: 200,
  normalizeVaultLabel: (id: string, label: string) => label.trim() || id,
}))
vi.mock('../web/vault-bindings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/vault-bindings.js')>()),
  addBinding: () => undefined,
  syncSecret: () => ({ updated: 0, errors: [] }),
}))

const savedEnvDir = process.env.CLAUDECLAW_ENV_DIR
process.env.CLAUDECLAW_ENV_DIR = STORE
const { tryHandleConnectors, vaultAndBindEnvSecrets } = await import('../web/routes/connectors.js')
const { isSshPrivateKeyId } = await import('../web/vault-acl.js')
const { logger } = await import('../logger.js')

const VALUE = 'value-that-must-not-be-logged'
const MCP = join(STORE, 'mcp.json')
writeFileSync(MCP, JSON.stringify({ mcpServers: { s: { env: { K: VALUE } } } }))

afterAll(() => {
  if (savedEnvDir === undefined) delete process.env.CLAUDECLAW_ENV_DIR
  else process.env.CLAUDECLAW_ENV_DIR = savedEnvDir
  rmSync(STORE, { recursive: true, force: true })
})
beforeEach(() => { setSecret.mockClear(); vi.mocked(logger.warn).mockClear() })

type Auth = RouteContext['auth']
const TOKEN = { kind: 'token', agent: 'zz-agent' } as Auth
const SESSION = { kind: 'session', user: 'owner' } as Auth
async function post(path: string, body: unknown, auth: Auth) {
  const res = { statusCode: 200, body: '', writeHead(c: number) { res.statusCode = c }, end(b?: string) { res.body = b ?? '' }, setHeader() {}, getHeader() {} }
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, method: 'POST', url: path }) as unknown as http.IncomingMessage
  await tryHandleConnectors({ req, res: res as unknown as http.ServerResponse, path, method: 'POST', url: new URL(`http://127.0.0.1:3420${path}`), auth })
  return res
}
const imp = (vaultId: string) => ({ serverName: 's', envVar: 'K', vaultId, label: 'x', createBinding: false, targets: [{ mcpFilePath: MCP, serverName: 's' }] })
const store = (id: string, auth: Auth) => post('/api/vault', { id, label: 'x', value: VALUE }, auth)
const load = (ids: string[], auth: Auth) => post('/api/vault/import', { imports: ids.map(imp) }, auth)
const refusedRows = () => vi.mocked(logger.warn).mock.calls.map((c) => c[0] as Record<string, unknown>).filter((r) => r.event === 'vault-write-refused')

describe.each([
  ['the shared token', TOKEN, { kind: 'token', principal: 'token', claimed: 'zz-agent' }],
  ['the owner session', SESSION, { kind: 'session', principal: 'owner', claimed: null }],
] as const)('an ssh-key- id from %s', (_who, auth, caller) => {
  it.each(['ssh-key-new', 'ssh-key-stored', '  ssh-key-stored  '])('POST /api/vault %j: 403, nothing stored, one row', async (id) => {
    const r = await store(id, auth)
    expect(r.statusCode).toBe(403)
    expect(JSON.parse(r.body).error).toContain('SSH key pool')
    expect(setSecret).not.toHaveBeenCalled()
    expect(refusedRows()).toEqual([{ event: 'vault-write-refused', id: id.trim(), ...caller, path: '/api/vault', reason: 'ssh-key' }])
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(VALUE)
  })

  it.each(['ssh-key-new', 'ssh-key-stored', '  ssh-key-stored  '])('import into %j beside an ordinary id: 403, neither is stored, one row', async (id) => {
    const r = await load(['ORDINARY', id], auth)
    expect(r.statusCode).toBe(403)
    expect(JSON.parse(r.body).error).toContain('SSH key pool')
    expect(setSecret).not.toHaveBeenCalled()
    expect(refusedRows()).toEqual([{ event: 'vault-write-refused', id: id.trim(), ...caller, path: '/api/vault/import', reason: 'ssh-key' }])
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(VALUE)
  })
})

describe('any other id is written as before', () => {
  it.each(['ORDINARY', 'ssh-keys-note', 'my-ssh-key-1'])('%s: stored by both routes, no row', async (id) => {
    expect((await store(id, TOKEN)).statusCode).toBe(200)
    expect((await load([id], TOKEN)).statusCode).toBe(200)
    expect(setSecret.mock.calls).toEqual([[id, 'x', VALUE], [id, 'x', VALUE]])
    expect(refusedRows()).toEqual([])
  })
})

describe('an import follows the id rules of POST /api/vault', () => {
  it.each(['web-login-shop', '  Web-Login-shop  '])('a web login id (%j) beside an ordinary one, from the owner too: 403, neither is stored', async (id) => {
    for (const auth of [TOKEN, SESSION]) {
      const r = await load(['ORDINARY', id], auth)
      expect(r.statusCode).toBe(403)
      expect(JSON.parse(r.body).error).toContain('/api/vault/web-logins')
    }
    expect(setSecret).not.toHaveBeenCalled()
  })

  it.each([[['ssh-key-new']], [{ id: 'x' }], [7], [null], [''], ['   ']])('%j is no id: 400, the ordinary one beside it is not stored', async (id) => {
    const r = await load(['ORDINARY', id as string], SESSION)
    expect(r.statusCode).toBe(400)
    expect(setSecret).not.toHaveBeenCalled()
  })
})

// The id is made of the server's name and the variable's.
describe('the secrets of an installed MCP server', () => {
  it.each([['ssh', 'KEY-A', 'ssh-key-a'], ['SSH Key', 'TOKEN', 'ssh-key-token'], ['web-login', 'PASS', 'web-login-pass'], ['Desktop Endpoint', 'LAB', 'desktop-endpoint-lab']])('server %j with %s would write %s: refused', (server, key, id) => {
    expect(() => vaultAndBindEnvSecrets(server, MCP, { [key]: VALUE })).toThrow(id)
    expect(setSecret).not.toHaveBeenCalled()
  })

  it('one such key refuses the ones before it too', () => {
    expect(() => vaultAndBindEnvSecrets('ssh', MCP, { HOST_TOKEN: 'v', 'KEY-A': VALUE })).toThrow('ssh-key-a')
    expect(setSecret).not.toHaveBeenCalled()
  })

  it('any other name is stored as before, and an empty value is passed over', () => {
    vaultAndBindEnvSecrets('ssh', MCP, { HOST_TOKEN: VALUE, 'KEY-A': '' })
    expect(setSecret.mock.calls).toEqual([['ssh-host_token', 'HOST_TOKEN (ssh)', VALUE]])
  })
})

// The .mjs resolvers run on their own and cannot import the TypeScript predicate, and the writers build the id themselves. Each
// copy is right on its own when the prefix changes in one place only, so they are held together here.
describe('one ssh-key prefix in every file that spells it out', () => {
  const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', file), 'utf-8')
  const prefix = /function isSshPrivateKeyId\(.*\n\s*return id\.trim\(\)\.startsWith\('([^']+)'\)/.exec(read('src/web/vault-acl.ts'))?.[1]

  it('the predicate holds the prefix read from it', () => {
    expect(prefix).toBeTruthy()
    expect([isSshPrivateKeyId(`${prefix}1`), isSshPrivateKeyId(`x${prefix}1`)]).toEqual([true, false])
  })

  it.each([
    ['scripts/vault-resolve.mjs', /\bsecretId\.startsWith\('([^']+)'\)/g, 1],
    ['scripts/vault-headers-helper.mjs', /\bvaultId\.startsWith\('([^']+)'\)/g, 1],
    ['src/web/routes/operator.ts', /const SSH_KEY_PREFIX = '([^']+)'/g, 1],
    ['src/web/routes/connectors.ts', /!s\.id\.startsWith\('([^']+)'\)/g, 1],
    ['src/web/routes/vault-ssh.ts', /const vaultKeyId = `([^`$]+)\$\{/g, 1],
    ['src/web/routes/vault-ssh-keys.ts', /const vaultKeyId = `([^`$]+)\$\{/g, 2],
  ])('%s', (file, spelled, times) => {
    expect([...read(file).matchAll(spelled)].map((m) => m[1])).toEqual(Array(times).fill(prefix))
  })
})
