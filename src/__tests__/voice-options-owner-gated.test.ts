// GROMZOVOICEPROVIDER1207 5a (Dani 38891): the two voice list settings decide which voices the owner's app may pick
// for a call billed to the owner's provider account, so through POST/DELETE /api/settings any change of them needs
// the owner (ownerGated): the shared fleet token and a device key get 403.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

const settings = new Map<string, string>()
vi.mock('../settings-store.js', async (orig) => ({
  ...(await orig<typeof import('../settings-store.js')>()),
  getEffectiveSettingValue: (k: string) => settings.get(k) ?? '',
  getEffectiveSettingSource: (k: string) => ({ value: settings.get(k) ?? '', source: settings.has(k) ? 'override' : 'default' }),
  getSettingFallback: () => ({ value: '', source: 'default' }),
  setOverride: (k: string, v: unknown) => { settings.set(k, String(v)); return { ok: true } },
  clearOverride: (k: string) => { const had = settings.delete(k); return { ok: true, removed: had } },
}))
vi.mock('../db.js', async (orig) => ({ ...(await orig<typeof import('../db.js')>()), logConfigChange: () => {} }))
vi.mock('../store-watcher.js', () => ({ setStoreWriteActor: () => {} }))
vi.mock('../web/claude-rotation-heartbeat.js', () => ({ syncRotationHeartbeatTask: () => {} }))

const { tryHandleSettings } = await import('../web/routes/settings.js')
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')

const CASES: Array<[string, string, string]> = [
  ['VOICE_LIVE_OPENAI_VOICES', 'fixture-a,fixture-b', 'fixture-c'],
  ['VOICE_LIVE_GEMINI_VOICES', 'FixtureA,FixtureB', 'FixtureC'],
]

type Auth = { kind: 'token' | 'session' | 'device'; scope?: 'full' | 'operator'; user?: string }
async function call(method: 'POST' | 'DELETE', path: string, body: unknown, auth: Auth, headers: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  const str = body === undefined ? '' : JSON.stringify(body)
  const req: any = { headers, on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data' && str) cb(Buffer.from(str)); if (ev === 'end') cb() } }
  const url = new URL(`http://localhost${path}`)
  expect(await tryHandleSettings({ req, res, path: url.pathname, method, url, auth } as any)).toBe(true)
  return out
}
let ownerId = 0
const ownerCookie = () => `${SESSION_COOKIE_NAME}=${createSession({ userId: ownerId, username: 'owner' })}`

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  settings.clear()
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  ownerId = createDashboardUser('owner', 'x'.repeat(60)).id
})

describe('route: a voice list setting is the owner\'s to change', () => {
  it.each(CASES)('%s: the shared token and a device key get 403 for a set and a reset; the value stays', async (key, value, other) => {
    settings.set(key, value)
    const r = await call('POST', '/api/settings', { key, value: other }, { kind: 'token' })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('owner_session_required')
    expect((await call('POST', '/api/settings', { key, value: '' }, { kind: 'token' })).status).toBe(403)
    expect((await call('DELETE', `/api/settings/${key}`, undefined, { kind: 'token' })).status).toBe(403)
    expect((await call('POST', '/api/settings', { key, value: other }, { kind: 'device', scope: 'full' })).status).toBe(403)
    expect(settings.get(key)).toBe(value)
  })

  it.each(CASES)('%s: the owner session may set and reset it', async (key, value) => {
    const owner = { kind: 'session' as const, user: 'owner' }
    expect((await call('POST', '/api/settings', { key, value }, owner, { cookie: ownerCookie() })).status).toBe(200)
    expect(settings.get(key)).toBe(value)
    expect((await call('DELETE', `/api/settings/${key}`, undefined, owner, { cookie: ownerCookie() })).status).toBe(200)
    expect(settings.has(key)).toBe(false)
  })
})
