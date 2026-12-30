// CONNHUOWNERGATE1204: POST /api/connectors-hu/install and /configure are owner-only. A refused call reaches neither
// the vault nor a child process. The vault and execFile are mocked: a call that slipped past the gate is counted,
// never run.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

const setSecret = vi.fn()
vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  setSecret: (...a: unknown[]) => setSecret(...a),
  getSecret: () => null,
}))
const execFileMock = vi.fn((...args: unknown[]) => {
  const cb = args.find((a) => typeof a === 'function') as ((e: Error, o: string, e2: string) => void) | undefined
  cb?.(new Error('execFile is mocked in connectors-hu-owner-gate.test.ts'), '', '')
  return {}
})
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (...a: unknown[]) => execFileMock(...a),
}))

const { tryHandleConnectorsHu } = await import('../web/routes/connectors-hu.js')
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')

type Auth = { kind: 'token' | 'session' | 'device'; scope?: 'full'; user?: string; agent?: string; tokenAgent?: string }
async function call(path: string, body: unknown, auth: Auth, headers: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 200, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  const str = body === undefined ? '' : JSON.stringify(body)
  const req: any = { method: 'POST', url: path, headers, on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data' && str) cb(Buffer.from(str)); if (ev === 'end') cb() } }
  const url = new URL(`http://localhost${path}`)
  expect(await tryHandleConnectorsHu({ req, res, path: url.pathname, method: 'POST', url, auth } as any)).toBe(true)
  return out
}
let ownerId = 0
const ownerCookie = () => `${SESSION_COOKIE_NAME}=${createSession({ userId: ownerId, username: 'owner' })}`

const ROUTES: Array<[string, unknown]> = [
  ['/api/connectors-hu/install', undefined],
  ['/api/connectors-hu/configure', { token: 'cnk-test-token' }],
]

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  setSecret.mockClear()
  execFileMock.mockClear()
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  ownerId = createDashboardUser('owner', 'x'.repeat(60)).id
})

describe('connectors.hu install and configure need the owner', () => {
  it.each(ROUTES)('%s: the shared token gets 403 and nothing runs or is stored', async (path, body) => {
    const r = await call(path, body, { kind: 'token' })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('owner_session_required')
    expect(setSecret).not.toHaveBeenCalled()
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it.each(ROUTES)('%s: a token naming an agent gets 403 even with the owner cookie beside it', async (path, body) => {
    const r = await call(path, body, { kind: 'token', tokenAgent: 'dani' }, { cookie: ownerCookie() })
    expect(r.status).toBe(403)
    expect(setSecret).not.toHaveBeenCalled()
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it.each(ROUTES)('%s: a full Bridge key without the owner cookie gets 403', async (path, body) => {
    const r = await call(path, body, { kind: 'device', scope: 'full' })
    expect(r.status).toBe(403)
    expect(setSecret).not.toHaveBeenCalled()
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it.each(ROUTES)('%s: before the first login the bare token is still refused (no first-run path)', async (path, body) => {
    getDb().exec('DELETE FROM dashboard_users')
    const r = await call(path, body, { kind: 'token' })
    expect(r.status).toBe(403)
    expect(setSecret).not.toHaveBeenCalled()
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it('install: the owner session reaches the installer', async () => {
    const r = await call('/api/connectors-hu/install', undefined, { kind: 'session', user: 'owner' })
    expect(r.status).not.toBe(403)
    expect(execFileMock.mock.calls.some((c) => c[0] === '/bin/sh')).toBe(true)
  })

  it('configure: the owner session stores the token', async () => {
    const r = await call('/api/connectors-hu/configure', { token: 'cnk-test-token' }, { kind: 'session', user: 'owner' })
    expect(r.status).not.toBe(403)
    expect(setSecret).toHaveBeenCalledWith('CONNECTORS_HU_TOKEN', expect.any(String), 'cnk-test-token')
  })

  it('configure: the shared token with the owner session cookie beside it passes', async () => {
    const r = await call('/api/connectors-hu/configure', { token: 'cnk-test-token' }, { kind: 'token' }, { cookie: ownerCookie() })
    expect(r.status).not.toBe(403)
    expect(setSecret).toHaveBeenCalledTimes(1)
  })
})
