// VAULTWRITEGATE1204: the shared access token (every sub-agent holds it) may store a NEW secret id, but replacing a
// secret that already exists, importing into one, or deleting any secret needs the owner (dashboard login). A refused
// call stores and deletes nothing.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const STORE = mkdtempSync(join(tmpdir(), 'vault-overwrite-gate-'))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), STORE_DIR: STORE }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, PRETTY_OPTIONS: {} }))

const setSecret = vi.fn()
const deleteSecret = vi.fn(() => true)
vi.mock('../web/vault.js', () => ({
  listSecrets: () => ['CONNECTORS_HU_TOKEN', 'SLACK_ACCESS_TOKEN', 'SLACK_REFRESH_TOKEN'].map((id) => ({ id, label: 'x', createdAt: '', updatedAt: '' })),
  setSecret: (...a: unknown[]) => (setSecret as any)(...a),
  deleteSecret: (...a: unknown[]) => (deleteSecret as any)(...a),
  getSecret: () => null,
  getSecretsForEnv: () => ({}),
  updateSecretLabel: () => false,
  VAULT_LABEL_MAX_LENGTH: 200,
  normalizeVaultLabel: (id: string, label: string) => label.trim() || id,
}))
vi.mock('../web/vault-bindings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/vault-bindings.js')>()),
  syncSecret: () => ({ updated: 0, errors: [] }),
  removeBindingsForSecret: () => undefined,
}))
// The real gate (mayActAsOwner); only the refusal's body is simplified (no dashboard-user lookup in a unit test).
vi.mock('../web/routes/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/routes/auth.js')>()),
  refuseOwner: (res: http.ServerResponse, msg: string) => {
    res.writeHead(403, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 'owner_session_required', error: msg }))
  },
}))

const savedEnvDir = process.env.CLAUDECLAW_ENV_DIR
process.env.CLAUDECLAW_ENV_DIR = STORE
const { tryHandleConnectors } = await import('../web/routes/connectors.js')
const { logger } = await import('../logger.js')

afterAll(() => {
  if (savedEnvDir === undefined) delete process.env.CLAUDECLAW_ENV_DIR
  else process.env.CLAUDECLAW_ENV_DIR = savedEnvDir
  rmSync(STORE, { recursive: true, force: true })
})
beforeEach(() => { setSecret.mockClear(); deleteSecret.mockClear(); vi.mocked(logger.warn).mockClear() })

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
type Auth = RouteContext['auth']
const TOKEN: Auth = { kind: 'token', agent: 'zz-agent' } as Auth
const SESSION: Auth = { kind: 'session' } as Auth
async function call(method: string, path: string, body: unknown, auth: Auth) {
  const res = mkRes()
  const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]) as unknown as http.IncomingMessage
  Object.assign(req, { headers: {}, method, url: path })
  const ctx: RouteContext = { req, res: res as unknown as http.ServerResponse, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth }
  await tryHandleConnectors(ctx)
  return res
}

describe('generic vault routes: only the owner replaces or deletes an existing secret', () => {
  it.each(['CONNECTORS_HU_TOKEN', '  CONNECTORS_HU_TOKEN  '])('POST over an existing id (%j) with the shared token: 403, nothing stored', async (id) => {
    const r = await call('POST', '/api/vault', { id, label: 'x', value: 'other-account' }, TOKEN)
    expect(r.statusCode).toBe(403)
    expect(JSON.parse(r.body).code).toBe('owner_session_required')
    expect(setSecret).not.toHaveBeenCalled()
  })
  it('POST of a new id with the shared token: stored', async () => {
    const r = await call('POST', '/api/vault', { id: 'NEW_FLEET_SECRET', label: 'x', value: 'v' }, TOKEN)
    expect(r.statusCode).toBe(200)
    expect(setSecret).toHaveBeenCalledWith('NEW_FLEET_SECRET', 'x', 'v')
  })
  it('POST over an existing id with the owner session: stored', async () => {
    const r = await call('POST', '/api/vault', { id: 'CONNECTORS_HU_TOKEN', label: 'x', value: 'rotated' }, SESSION)
    expect(r.statusCode).toBe(200)
    expect(setSecret).toHaveBeenCalledWith('CONNECTORS_HU_TOKEN', 'x', 'rotated')
  })
  it.each(['CONNECTORS_HU_TOKEN', 'NOT_STORED_ID'])('DELETE %s with the shared token: 403, nothing deleted', async (id) => {
    const r = await call('DELETE', `/api/vault/${id}`, undefined, TOKEN)
    expect(r.statusCode).toBe(403)
    expect(deleteSecret).not.toHaveBeenCalled()
  })
  it('DELETE with the owner session: deleted', async () => {
    const r = await call('DELETE', '/api/vault/CONNECTORS_HU_TOKEN', undefined, SESSION)
    expect(r.statusCode).toBe(200)
    expect(deleteSecret).toHaveBeenCalledWith('CONNECTORS_HU_TOKEN')
  })
  it('import into an existing id with the shared token: 403 before anything is read or stored', async () => {
    const r = await call('POST', '/api/vault/import', { imports: [{ serverName: 's', envVar: 'K', vaultId: 'CONNECTORS_HU_TOKEN', label: 'x', createBinding: false, targets: [] }] }, TOKEN)
    expect(r.statusCode).toBe(403)
    expect(setSecret).not.toHaveBeenCalled()
  })
  it('import into a new id with the shared token passes the gate', async () => {
    const r = await call('POST', '/api/vault/import', { imports: [{ serverName: 's', envVar: 'K', vaultId: 'NEW_FLEET_SECRET', label: 'x', createBinding: false, targets: [] }] }, TOKEN)
    expect(r.statusCode).toBe(200)
  })
  it.each(['SLACK_ACCESS_TOKEN', 'SLACK_REFRESH_TOKEN'])('machine-rotated %s: the shared token may replace it, and the overwrite is audited without the value', async (id) => {
    const r = await call('POST', '/api/vault', { id, label: 'x', value: 'rotated-value' }, TOKEN)
    expect(r.statusCode).toBe(200)
    expect(setSecret).toHaveBeenCalledWith(id, 'x', 'rotated-value')
    const audit = vi.mocked(logger.warn).mock.calls.find((c) => (c[0] as { event?: string })?.event === 'vault-overwrite')
    expect(audit?.[0]).toMatchObject({ id, reason: 'machine-rotated' })
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('rotated-value')
  })
  it('a name merely like a machine-rotated id is not on the list: 403', async () => {
    const r = await call('POST', '/api/vault', { id: 'CONNECTORS_HU_TOKEN', label: 'x', value: 'v' }, TOKEN)
    expect(r.statusCode).toBe(403)
  })
  it('machine-rotated ids are still owner-only to delete', async () => {
    const r = await call('DELETE', '/api/vault/SLACK_REFRESH_TOKEN', undefined, TOKEN)
    expect(r.statusCode).toBe(403)
    expect(deleteSecret).not.toHaveBeenCalled()
  })
  it('the owner replacing a machine-rotated id is not an audited token overwrite', async () => {
    const r = await call('POST', '/api/vault', { id: 'SLACK_ACCESS_TOKEN', label: 'x', value: 'v' }, SESSION)
    expect(r.statusCode).toBe(200)
    expect(vi.mocked(logger.warn).mock.calls.some((c) => (c[0] as { event?: string })?.event === 'vault-overwrite')).toBe(false)
  })
  it('import into a machine-rotated id with the shared token: 403 (the exception is POST /api/vault only)', async () => {
    const r = await call('POST', '/api/vault/import', { imports: [{ serverName: 's', envVar: 'K', vaultId: 'SLACK_REFRESH_TOKEN', label: 'x', createBinding: false, targets: [] }] }, TOKEN)
    expect(r.statusCode).toBe(403)
  })
  it.each([['  CONNECTORS_HU_TOKEN  ', 403], ['  NEW_FLEET_SECRET  ', 200]] as const)('import with a padded id (%j): the gate and the store use the same trimmed id', async (vaultId, status) => {
    const mcp = join(STORE, 'mcp-padded.json')
    writeFileSync(mcp, JSON.stringify({ mcpServers: { s: { env: { K: 'imported-value' } } } }))
    const r = await call('POST', '/api/vault/import', { imports: [{ serverName: 's', envVar: 'K', vaultId, label: 'x', createBinding: false, targets: [{ mcpFilePath: mcp, serverName: 's' }] }] }, TOKEN)
    expect(r.statusCode).toBe(status)
    if (status === 403) expect(setSecret).not.toHaveBeenCalled()
    else expect(setSecret).toHaveBeenCalledWith(vaultId.trim(), 'x', 'imported-value')
  })
})
